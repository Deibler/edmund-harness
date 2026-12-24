/** Reads the spreadsheet it is given and prints its cells. Started by `lookInSheet`. */
import { readSheet } from "./sheet.ts";

process.stdout.write(JSON.stringify(readSheet(process.argv[2] ?? "")));
