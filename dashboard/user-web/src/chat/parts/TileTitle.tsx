/** What a card is called. It opens the card, and all of the card opens with it. */
export function TileTitle({ title, onOpen }: { title: string; onOpen: () => void }) {
  return (
    <h3>
      <button type="button" onClick={onOpen}>
        <span>{title}</span>
      </button>
    </h3>
  );
}
