import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { extname, join } from "node:path";
import { z } from "zod";
import type { ToolDef, ToolResult } from "../../../src/mcp/tools/types.ts";
import { shelveFile } from "../../../src/shelf/shelf.ts";
import { assertPathSafe } from "../../../src/util/path-safety.ts";
import { colorName } from "../src/color.ts";
import {
  SORTS as MW_SORTS,
  fetchPicture,
  design as mwDesign,
  designId as mwDesignId,
  downloadProfile as mwDownload,
  search as mwSearch,
  sendLoginCode as mwSendCode,
  verifyLoginCode as mwVerify,
  readCloud,
} from "../src/makerworld.ts";
import { readSidecar, safeName } from "../src/slicer.ts";
import { bedLabelFor, printablePlate, readSliced, zipEntry } from "../src/threemf.ts";
import { formatMinutes } from "../src/watches.ts";
import { type PrinterKit, image, text } from "./kit.ts";

/** Models from MakerWorld, and a kit for publishing one there. */
export function makerworldTools(kit: PrinterKit): ToolDef[] {
  const { ctx, cfg, workDir, approver, isApproverSession, withStore } = kit;
  return [
    {
      name: "makerworld_search",
      description:
        "Search MakerWorld (Bambu's model site, millions of free printable models) for something to print. Returns the top models with their cover pictures (look at them), downloads, license and link. Covers are saved so you can send them to the person.",
      inputSchema: z.object({
        query: z.string(),
        sort: z
          .enum(MW_SORTS)
          .optional()
          .describe(
            "score (relevance, default), hotScore (trending), downloadCount, likeCount, newUploads.",
          ),
        page: z.number().int().min(1).optional(),
        pictures: z
          .number()
          .int()
          .min(0)
          .max(6)
          .optional()
          .describe("How many covers to look at (default 4)."),
      }),
      handler: async (args) => {
        try {
          const per = 8;
          const r = await mwSearch(String(args.query), {
            limit: per,
            offset: ((args.page ?? 1) - 1) * per,
            sort: args.sort,
          });
          if (!r.hits.length) return text(`Nothing on MakerWorld for "${args.query}".`);
          const dir = join(workDir, "makerworld");
          mkdirSync(dir, { recursive: true });
          const content: ToolResult["content"] = [];
          const lines = [
            `${r.total} results for "${args.query}"${args.page && args.page > 1 ? `, page ${args.page}` : ""}:`,
          ];
          const shown = Math.min(args.pictures ?? 4, r.hits.length);
          for (const [i, h] of r.hits.entries()) {
            let pic = "";
            if (i < shown && h.cover) {
              pic = await fetchPicture(h.cover, join(dir, `${h.id}-cover.jpg`), 768).catch(
                () => "",
              );
            }
            lines.push(
              `${i + 1}. ${h.title} by ${h.creator} (model ${h.id}): ${h.downloads.toLocaleString()} downloads, ${h.prints.toLocaleString()} prints, ${h.likes.toLocaleString()} likes. ${h.license}. ${h.url}${pic ? `\n   cover saved: ${pic}` : ""}`,
            );
            if (pic)
              content.push(
                { type: "text", text: `${i + 1}. ${h.title}` },
                image(readFileSync(pic), "image/jpeg"),
              );
          }
          lines.push(
            "makerworld_model shows a model's photos and print profiles; makerworld_download fetches it to slice and print.",
          );
          return { content: [{ type: "text", text: lines.join("\n") }, ...content] };
        } catch (e) {
          return text(`MakerWorld search failed: ${(e as Error).message}`, true);
        }
      },
    },
    {
      name: "makerworld_model",
      description:
        "One MakerWorld model in full: description, license (and whether remixes are allowed), and every print profile with its printer, time, grams and colors per plate, marked when it fits the P2S. Downloads its photos so you can look at them and send them to the person (send_attachment).",
      inputSchema: z.object({
        model: z.string().describe("Model id or makerworld.com link."),
        photos: z
          .number()
          .int()
          .min(0)
          .max(8)
          .optional()
          .describe("How many photos to fetch and look at (default 3)."),
      }),
      handler: async (args) => {
        const id = mwDesignId(String(args.model));
        if (!id) return text("Give a MakerWorld model id or link.", true);
        try {
          const d = await mwDesign(id);
          const dir = join(workDir, "makerworld", String(id));
          mkdirSync(dir, { recursive: true });
          const content: ToolResult["content"] = [];
          const saved: string[] = [];
          for (const [i, url] of d.pictures.slice(0, args.photos ?? 3).entries()) {
            const pic = await fetchPicture(url, join(dir, `photo-${i + 1}.jpg`), 1280).catch(
              () => "",
            );
            if (pic) {
              saved.push(pic);
              content.push(image(readFileSync(pic), "image/jpeg"));
            }
          }
          const profiles = d.profiles.map(
            (p) =>
              `  profile ${p.id} "${p.title}" for ${p.printer || "?"}${p.forP2S ? " (fits the P2S)" : ""}, ${p.layerHeight || "?"} mm layers: ${p.plates
                .map(
                  (pl) =>
                    `plate ${pl.index} ${formatMinutes(pl.minutes)} ${pl.grams} g [${pl.filaments.map((f) => `${colorName(f.color)} ${f.type}`).join(", ")}]`,
                )
                .join("; ")}${p.id === d.defaultProfile ? " (default)" : ""}`,
          );
          const lines = [
            `${d.title} by ${d.creator}: ${d.url}`,
            `${d.downloads.toLocaleString()} downloads, ${d.prints.toLocaleString()} prints, ${d.likes.toLocaleString()} likes. ${d.categories.join(", ")}.`,
            `License: ${d.license}${d.allowRemix ? "; remixes allowed" : "; remixes not allowed (fine to print and alter for personal use, not to publish)"}.`,
            `Print profiles:`,
            ...profiles,
            "",
            d.summary,
            saved.length ? `\nPhotos saved (send with send_attachment): ${saved.join(", ")}` : "",
          ];
          return { content: [{ type: "text", text: lines.join("\n") }, ...content] };
        } catch (e) {
          return text(`Could not read that model: ${(e as Error).message}`, true);
        }
      },
    },
    {
      name: "makerworld_download",
      description:
        "Download a MakerWorld model's project file (a print profile; the one made for the P2S, else the default) into this chat's folder, ready for print_slice, which re-slices it for the P2S with any changes: colors (the filament list), scale, rotation, settings, one plate of many. For changes to the shape itself, set export_parts to also get its objects as STL files to edit, then slice those as parts.",
      inputSchema: z.object({
        model: z.string().describe("Model id or makerworld.com link."),
        profile_id: z
          .number()
          .int()
          .optional()
          .describe("A specific print profile from makerworld_model."),
        export_parts: z
          .boolean()
          .optional()
          .describe(
            "Also export each object as an STL for editing (painted colors do not survive this).",
          ),
      }),
      handler: async (args) => {
        const id = mwDesignId(String(args.model));
        if (!id) return text("Give a MakerWorld model id or link.", true);
        try {
          const d = await mwDesign(id);
          const prof =
            d.profiles.find((p) => p.id === args.profile_id) ??
            d.profiles.find((p) => p.forP2S && p.id === d.defaultProfile) ??
            d.profiles.find((p) => p.forP2S) ??
            d.profiles.find((p) => p.id === d.defaultProfile) ??
            d.profiles[0];
          if (!prof) return text("That model has no downloadable print profile.", true);
          const dir = join(workDir, "makerworld", String(id));
          mkdirSync(dir, { recursive: true });
          const out = join(dir, `${safeName(d.title)}-${prof.id}.3mf`);
          await mwDownload(ctx.dataDir, prof.id, out);
          const info = readSliced(out);
          const lines = [
            `Downloaded "${d.title}" profile ${prof.id} "${prof.title}" (made for ${prof.printer || "?"}) to ${out}.`,
            `Plates: ${prof.plates.map((pl) => `${pl.index} (${formatMinutes(pl.minutes)}, ${pl.grams} g, ${pl.filaments.map((f) => `filament ${f.color} ${f.type}`).join(" + ")})`).join("; ") || "1"}.`,
            `License: ${d.license}.`,
          ];
          const content: ToolResult["content"] = [];
          const creatorPlate = zipEntry(out, "Metadata/plate_1.png");
          if (creatorPlate)
            content.push({ type: "text", text: "The creator's plate:" }, image(creatorPlate));
          if (args.export_parts) {
            const partsDir = join(dir, "parts");
            mkdirSync(partsDir, { recursive: true });
            const r = Bun.spawnSync(
              [
                cfg.slicer_path,
                "--datadir",
                join(dir, ".bs"),
                "--debug",
                "1",
                "--export-stls",
                partsDir,
                out,
              ],
              {
                env: { ...process.env, HOME: join(dir, ".bs") },
                // The slicer writes its result.json into the working directory.
                cwd: partsDir,
              },
            );
            const parts =
              r.exitCode === 0 ? readdirSync(partsDir).filter((f) => f.endsWith(".stl")) : [];
            lines.push(
              parts.length
                ? `Objects as STL in ${partsDir}: ${parts.join(", ")}`
                : "Could not export the objects as STL.",
            );
          }
          lines.push(
            `Next: print_slice with model "${out}", the filaments in order (${prof.plates[0]?.filaments.length ?? info.plates[0]?.needs.length ?? 1} of them; use tray numbers to print with what is loaded), plate_index for one plate of several, and any scale, rotation or settings changes. Then print_preview.`,
          );
          return { content: [{ type: "text", text: lines.join("\n") }, ...content] };
        } catch (e) {
          return text(`Download failed: ${(e as Error).message}`, true);
        }
      },
    },
    {
      name: "makerworld_login",
      description: `Sign Edmund in to ${approver}'s Bambu account so you can download MakerWorld files, with a code Bambu emails (no password). Only in ${approver}'s own DM. The sign-in lasts about a year.`,
      inputSchema: z.object({
        action: z.enum(["status", "send_code", "verify"]),
        email: z.string().optional().describe("send_code/verify: the account's email."),
        code: z.string().optional().describe("verify: the code from the email."),
      }),
      handler: async (args) => {
        const c = readCloud(ctx.dataDir);
        if (args.action === "status") {
          return text(
            c
              ? `Signed in as ${c.account} until ${new Date(c.expiresMs).toDateString()}.`
              : "Not signed in to Bambu.",
          );
        }
        if (!isApproverSession)
          return text(`Only ${approver}, in their own DM, can sign Edmund in to Bambu.`, true);
        const email = String(args.email ?? c?.account ?? "").trim();
        if (!email.includes("@")) return text("Which email is the Bambu account on?", true);
        try {
          if (args.action === "send_code") {
            await mwSendCode(email);
            return text(
              `Bambu emailed a code to ${email}. Ask ${approver} for it, then call verify.`,
            );
          }
          if (!args.code) return text("Give the code from the email.", true);
          const cloud = await mwVerify(ctx.dataDir, email, String(args.code));
          return text(
            `Signed in as ${cloud.account} until ${new Date(cloud.expiresMs).toDateString()}.`,
          );
        } catch (e) {
          return text((e as Error).message, true);
        }
      },
    },
    {
      name: "makerworld_package",
      description:
        "For publishing a print on MakerWorld (Bambu's model site), only when the approver asks, in their DM: builds the upload kit (Bambu Studio project file with the print profile, cover images including real photos, title, description, tags, category, license) and puts it on their shelf. Publishing itself is done in the browser with their account; the 'printing' skill has the steps.",
      inputSchema: z.object({
        job_id: z.number().int().optional(),
        file: z
          .string()
          .optional()
          .describe("A project .3mf or sliced .gcode.3mf, if not from a job."),
        title: z.string(),
        summary: z.string().describe("One or two sentences for the listing."),
        description: z
          .string()
          .optional()
          .describe("The longer write-up: what it is, how it was designed, print tips."),
        tags: z.array(z.string()).optional(),
        category: z.string().optional(),
        license: z.string().optional().describe('Default "Standard Digital File License".'),
        photos: z
          .array(z.string())
          .optional()
          .describe("Extra photos to include (real prints sell a listing)."),
      }),
      handler: (args) => {
        if (!isApproverSession)
          return text(`Only ${approver}, in their own DM, can ask for a MakerWorld package.`, true);
        try {
          const job = args.job_id ? withStore((s) => s.job(args.job_id!)) : null;
          const file = args.file ?? job?.file;
          if (!file || !existsSync(file)) return text("Give a job or a file.", true);
          assertPathSafe(file);
          const dir = join(workDir, "makerworld", safeName(args.title));
          mkdirSync(dir, { recursive: true });
          const projectName = `${safeName(args.title)}${file.endsWith(".gcode.3mf") ? ".gcode.3mf" : extname(file)}`;
          writeFileSync(join(dir, projectName), readFileSync(file));
          const images: string[] = [];
          const png = zipEntry(file, `Metadata/plate_${printablePlate(file)?.index ?? 1}.png`);
          if (png) {
            writeFileSync(join(dir, "cover-render.png"), png);
            images.push("cover-render.png");
          }
          for (const [i, p] of [job?.finalPhoto, ...(args.photos ?? [])]
            .filter((x): x is string => !!x && existsSync(x))
            .entries()) {
            assertPathSafe(p);
            const name = `photo-${i + 1}${extname(p) || ".jpg"}`;
            writeFileSync(join(dir, name), readFileSync(p));
            images.push(name);
          }
          const side = readSidecar(file);
          const plate = printablePlate(file) ?? readSliced(file).plates[0];
          const settings = side
            ? [
                `Layer height ${side.report.layerHeight ?? "?"} mm, ${side.report.walls ?? "?"} walls, ${side.report.infill ?? "?"}% infill, ${bedLabelFor(side.bedType)}.`,
                `About ${formatMinutes((side.report.totalS || plate?.predictionS || 0) / 60)}, ${plate?.weightG.toFixed(0) ?? "?"} g.`,
                `Filament: ${(plate?.needs ?? []).map((n) => `${colorName(n.color)} ${n.type}`).join(", ")}.`,
              ]
            : [];
          const listing = [
            `# ${args.title}`,
            "",
            args.summary,
            "",
            args.description ?? "",
            "",
            "## Print settings",
            ...settings,
            "",
            `Tags: ${(args.tags ?? []).join(", ")}`,
            `Category: ${args.category ?? "(choose on upload)"}`,
            `License: ${args.license ?? "Standard Digital File License"}`,
            "",
            "## Files",
            `- ${projectName}`,
            ...images.map((i) => `- ${i}`),
          ].join("\n");
          writeFileSync(join(dir, "listing.md"), listing);
          const zip = `${dir}.zip`;
          const r = Bun.spawnSync(["/usr/bin/zip", "-qr", zip, "."], { cwd: dir });
          if (r.exitCode !== 0) return text("Could not zip the package.", true);
          let link = "";
          if (ctx.config.shelf?.origin) {
            link = shelveFile({
              dataDir: ctx.dataDir,
              sessionKey: ctx.sessionKey,
              src: zip,
              origin: ctx.config.shelf.origin,
              title: `MakerWorld kit: ${args.title}`,
            }).url;
          }
          return text(
            `Package at ${dir} (${images.length} images).${link ? `\nLink: ${link}` : ""}\nListing text is in listing.md. To publish, follow the MakerWorld section of the printing skill (upload at makerworld.com with the approver's account; it needs at least one real photo of the print).`,
          );
        } catch (e) {
          return text(`Package failed: ${(e as Error).message}`, true);
        }
      },
    },
  ];
}
