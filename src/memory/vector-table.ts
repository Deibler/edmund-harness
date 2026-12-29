/**
 * The search cache: every row of the recall index that a search needs, held
 * as columns instead of as an object a row.
 *
 * As objects the live index was 1.75 GB in memory (734,000 rows, 2026-12-25):
 * 1.1 GB of 32-bit vectors and the rest in the objects around them. That is
 * over 40% of what the whole daemon may hold before the resource governor
 * lets warm workers go, and a conversation whose worker was let go waits
 * about 7 s longer for its next reply. Here a vector is one byte a number
 * with a scale of its own, and the fields are typed arrays.
 *
 * A cosine read from the bytes is up to 0.003 off the exact one, on real
 * vectors, whose few large numbers set the scale. That is enough to choose
 * candidates by and not enough to rank them by: a search scores its last few
 * dozen on the exact vectors, which stay in the index (`VectorStore.search`).
 */

/** What a caller hands over, and what `get` gives back. */
export type TableRow = {
  ref: string;
  kind: string;
  chatGuid: string | null;
  sender: string | null;
  ts: number;
  /** The row's rowid in the index. A rewrite gives a row a new one, which is
   *  how a snapshot's copy of it is told from the current one. */
  rowid: number;
  vec: Float32Array;
};

/** A row as a filter sees it. */
export type RowFields = Omit<TableRow, "vec" | "rowid">;

/** A query vector in the form `score` multiplies by. */
export type TableQuery = { codes: Int32Array; scale: number };

const BLOCK_BITS = 13;
const BLOCK_ROWS = 1 << BLOCK_BITS;
const IN_BLOCK = BLOCK_ROWS - 1;
/** 12 bits of query times 7 of row, summed over a few thousand numbers, stays
 *  inside a 32-bit integer. */
const QUERY_LEVELS = 4095;
const ROW_LEVELS = 127;

type Block = {
  codes: Int8Array;
  scale: Float32Array;
  ts: Float64Array;
  rowid: Float64Array;
  kind: Uint32Array;
  chat: Uint32Array;
  sender: Uint32Array;
};

/** Repeated strings as numbers. Zero is null. */
class Names {
  private readonly ids = new Map<string, number>();
  readonly list: (string | null)[] = [null];

  add(name: string | null): number {
    if (name === null) return 0;
    let id = this.ids.get(name);
    if (id === undefined) {
      id = this.list.push(name) - 1;
      this.ids.set(name, id);
    }
    return id;
  }

  /** -1, which no row carries, for a name no row has had. */
  idOf(name: string): number {
    return this.ids.get(name) ?? -1;
  }
}

/** Rows of one vector width. A row keeps its slot until it is deleted. */
export class VectorTable {
  readonly kinds = new Names();
  readonly chats = new Names();
  readonly senders = new Names();
  private readonly blocks: Block[] = [];
  private readonly refs: (string | null)[] = [];
  private readonly slots = new Map<string, number>();
  private readonly free: number[] = [];

  constructor(readonly dim: number) {}

  get size(): number {
    return this.slots.size;
  }

  /** One past the highest slot in use; some below it may be empty. */
  get end(): number {
    return this.refs.length;
  }

  /** -1 when there is no such row. */
  slotOf(ref: string): number {
    return this.slots.get(ref) ?? -1;
  }

  /** Null for a slot whose row was deleted. */
  refAt(slot: number): string | null {
    return this.refs[slot] ?? null;
  }

  set(row: TableRow): number {
    const slot = this.claim(row.ref);
    this.writeFields(slot, row);
    const block = this.blocks[slot >> BLOCK_BITS]!;
    const at = (slot & IN_BLOCK) * this.dim;
    let peak = 0;
    for (let i = 0; i < this.dim; i++) peak = Math.max(peak, Math.abs(row.vec[i]!));
    const scale = peak / ROW_LEVELS;
    block.scale[slot & IN_BLOCK] = scale;
    for (let i = 0; i < this.dim; i++) {
      block.codes[at + i] = scale > 0 ? Math.round(row.vec[i]! / scale) : 0;
    }
    return slot;
  }

  /** A row whose vector is already in the table's own form (a snapshot's). */
  setCoded(row: Omit<TableRow, "vec">, codes: Int8Array, scale: number): number {
    const slot = this.claim(row.ref);
    this.writeFields(slot, row);
    const block = this.blocks[slot >> BLOCK_BITS]!;
    block.scale[slot & IN_BLOCK] = scale;
    block.codes.set(codes, (slot & IN_BLOCK) * this.dim);
    return slot;
  }

  delete(ref: string): boolean {
    const slot = this.slots.get(ref);
    if (slot === undefined) return false;
    this.slots.delete(ref);
    this.refs[slot] = null;
    this.free.push(slot);
    return true;
  }

  ts(slot: number): number {
    return this.blocks[slot >> BLOCK_BITS]!.ts[slot & IN_BLOCK]!;
  }
  rowid(slot: number): number {
    return this.blocks[slot >> BLOCK_BITS]!.rowid[slot & IN_BLOCK]!;
  }
  kindId(slot: number): number {
    return this.blocks[slot >> BLOCK_BITS]!.kind[slot & IN_BLOCK]!;
  }
  chatId(slot: number): number {
    return this.blocks[slot >> BLOCK_BITS]!.chat[slot & IN_BLOCK]!;
  }
  senderId(slot: number): number {
    return this.blocks[slot >> BLOCK_BITS]!.sender[slot & IN_BLOCK]!;
  }

  fields(slot: number): RowFields {
    return {
      ref: this.refs[slot]!,
      kind: this.kinds.list[this.kindId(slot)]!,
      chatGuid: this.chats.list[this.chatId(slot)]!,
      sender: this.senders.list[this.senderId(slot)]!,
      ts: this.ts(slot),
    };
  }

  /** The row's vector in the table's own form, not copied. */
  coded(slot: number): { codes: Int8Array; scale: number } {
    const block = this.blocks[slot >> BLOCK_BITS]!;
    const at = (slot & IN_BLOCK) * this.dim;
    return {
      codes: block.codes.subarray(at, at + this.dim),
      scale: block.scale[slot & IN_BLOCK]!,
    };
  }

  vector(slot: number): Float32Array {
    const { codes, scale } = this.coded(slot);
    return Float32Array.from(codes, (c) => c * scale);
  }

  query(vec: Float32Array): TableQuery {
    let peak = 0;
    for (const x of vec) peak = Math.max(peak, Math.abs(x));
    const scale = peak / QUERY_LEVELS;
    return { codes: Int32Array.from(vec, (x) => (scale > 0 ? Math.round(x / scale) : 0)), scale };
  }

  /** The dot product of a query and a row: the cosine, both being unit length.
   *  Whole numbers, four sums side by side: 28 ms for 300,000 rows of 384
   *  against 70 ms for one running sum of floats (2026-12-25). */
  score(query: TableQuery, slot: number): number {
    const block = this.blocks[slot >> BLOCK_BITS]!;
    const { codes } = block;
    const q = query.codes;
    const at = (slot & IN_BLOCK) * this.dim;
    const whole = this.dim & ~3;
    let a = 0;
    let b = 0;
    let c = 0;
    let d = 0;
    let i = 0;
    for (; i < whole; i += 4) {
      a = (a + Math.imul(q[i]!, codes[at + i]!)) | 0;
      b = (b + Math.imul(q[i + 1]!, codes[at + i + 1]!)) | 0;
      c = (c + Math.imul(q[i + 2]!, codes[at + i + 2]!)) | 0;
      d = (d + Math.imul(q[i + 3]!, codes[at + i + 3]!)) | 0;
    }
    for (; i < this.dim; i++) a = (a + Math.imul(q[i]!, codes[at + i]!)) | 0;
    return (a + b + c + d) * query.scale * block.scale[slot & IN_BLOCK]!;
  }

  private claim(ref: string): number {
    const held = this.slots.get(ref);
    if (held !== undefined) return held;
    const slot = this.free.pop() ?? this.refs.length;
    this.refs[slot] = ref;
    this.slots.set(ref, slot);
    if (slot >> BLOCK_BITS === this.blocks.length) this.blocks.push(this.emptyBlock());
    return slot;
  }

  private emptyBlock(): Block {
    return {
      codes: new Int8Array(BLOCK_ROWS * this.dim),
      scale: new Float32Array(BLOCK_ROWS),
      ts: new Float64Array(BLOCK_ROWS),
      rowid: new Float64Array(BLOCK_ROWS),
      kind: new Uint32Array(BLOCK_ROWS),
      chat: new Uint32Array(BLOCK_ROWS),
      sender: new Uint32Array(BLOCK_ROWS),
    };
  }

  private writeFields(slot: number, row: Omit<TableRow, "vec">): void {
    const block = this.blocks[slot >> BLOCK_BITS]!;
    const at = slot & IN_BLOCK;
    block.ts[at] = row.ts;
    block.rowid[at] = row.rowid;
    block.kind[at] = this.kinds.add(row.kind);
    block.chat[at] = this.chats.add(row.chatGuid);
    block.sender[at] = this.senders.add(row.sender);
  }
}

/**
 * The tables of a store, one for each vector width it holds: one in practice,
 * and two while an index moves from one embedding model to another. A ref is
 * in one of them.
 */
export class VectorCache {
  private readonly tables = new Map<number, VectorTable>();

  get size(): number {
    let n = 0;
    for (const t of this.tables.values()) n += t.size;
    return n;
  }

  /** How many documents the rows of a kind are of: a chunk's ref is its
   *  document's, then `#` and a number. */
  documents(kind: string): number {
    const seen = new Set<string>();
    for (const table of this.tables.values()) {
      const wanted = table.kinds.idOf(kind);
      let last = "";
      for (let slot = 0; slot < table.end; slot++) {
        const ref = table.refAt(slot);
        if (ref === null || table.kindId(slot) !== wanted) continue;
        // A document's chunks mostly sit together.
        if (last && ref.startsWith(last) && ref[last.length] === "#") continue;
        const hash = ref.indexOf("#");
        last = hash < 0 ? ref : ref.slice(0, hash);
        seen.add(last);
      }
    }
    return seen.size;
  }

  /** The rows a query of this width can be compared with. */
  ofWidth(dim: number): VectorTable | null {
    return this.tables.get(dim) ?? null;
  }

  /** The width most rows have. */
  widest(): VectorTable | null {
    let most: VectorTable | null = null;
    for (const t of this.tables.values()) if (t.size > (most?.size ?? 0)) most = t;
    return most;
  }

  adopt(table: VectorTable): void {
    this.tables.set(table.dim, table);
  }

  set(row: TableRow): void {
    const dim = row.vec.length;
    for (const [width, t] of this.tables) if (width !== dim) t.delete(row.ref);
    let table = this.tables.get(dim);
    if (!table) {
      table = new VectorTable(dim);
      this.tables.set(dim, table);
    }
    table.set(row);
  }

  delete(ref: string): void {
    for (const t of this.tables.values()) t.delete(ref);
  }

  has(ref: string): boolean {
    return [...this.tables.values()].some((t) => t.slotOf(ref) >= 0);
  }

  get(ref: string): TableRow | undefined {
    for (const t of this.tables.values()) {
      const slot = t.slotOf(ref);
      if (slot >= 0) return rowAt(t, slot);
    }
    return undefined;
  }

  *values(): Generator<TableRow> {
    for (const t of this.tables.values()) {
      for (let slot = 0; slot < t.end; slot++) if (t.refAt(slot) !== null) yield rowAt(t, slot);
    }
  }
}

function rowAt(table: VectorTable, slot: number): TableRow {
  return { ...table.fields(slot), rowid: table.rowid(slot), vec: table.vector(slot) };
}
