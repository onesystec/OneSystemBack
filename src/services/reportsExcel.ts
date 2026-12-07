import ExcelJS from "exceljs";
import type { Cell, ColumnType, ReportTable } from "./reports.service.js";

/** A report as an Excel file: the same table the screen shows, with real numbers, days and times (so they sort and add up), links that open, and a second sheet saying what it is. */

const NUMBER_FORMAT: Partial<Record<ColumnType, string>> = { date: "dd/mm/yyyy", time: "hh:mm", int: "0", dec1: "0.0" };
const MIN_WIDTH: Record<ColumnType, number> = { text: 14, date: 12, time: 9, int: 10, dec1: 10, link: 22 };

/** The value an Excel cell holds for this cell of the table. */
function excelValue(type: ColumnType, cell: Cell): ExcelJS.CellValue {
  if (cell === null || cell === undefined || cell === "") return null;
  if (typeof cell === "object") return { text: cell.text, hyperlink: cell.url };
  if (type === "date" && typeof cell === "string") {
    const [y, m, d] = cell.split("-").map(Number);
    return new Date(Date.UTC(y!, m! - 1, d!));
  }
  if (type === "time" && typeof cell === "string") {
    const [h, m] = cell.split(":").map(Number);
    return ((h ?? 0) * 60 + (m ?? 0)) / 1440;
  }
  return cell;
}

const dayLabel = (day: string) => `${day.slice(8, 10)}/${day.slice(5, 7)}/${day.slice(0, 4)}`;

export async function reportToXlsx(table: ReportTable, generatedAt = new Date()): Promise<Buffer> {
  const workbook = new ExcelJS.Workbook();
  workbook.creator = "OneTrack";
  workbook.created = generatedAt;

  const sheet = workbook.addWorksheet(table.title.slice(0, 31));
  sheet.columns = table.columns.map((column) => ({ header: column.label, key: column.key }));

  for (const row of table.rows) {
    const added = sheet.addRow(table.columns.map((column) => excelValue(column.type, row[column.key] ?? null)));
    table.columns.forEach((column, index) => {
      const cell = added.getCell(index + 1);
      const format = NUMBER_FORMAT[column.type];
      if (format) cell.numFmt = format;
      if (column.type === "link" && cell.value) cell.font = { color: { argb: "FF1D4ED8" }, underline: true };
    });
  }

  const header = sheet.getRow(1);
  header.height = 22;
  header.eachCell((cell) => {
    cell.font = { bold: true, color: { argb: "FFFFFFFF" } };
    cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF1E3A8A" } };
    cell.alignment = { vertical: "middle", horizontal: "center", wrapText: true };
  });

  table.columns.forEach((column, index) => {
    const longest = table.rows.reduce((max, row) => {
      const cell = row[column.key];
      const text = cell && typeof cell === "object" ? cell.text : String(cell ?? "");
      return Math.max(max, text.length);
    }, 0);
    const width = Math.max(MIN_WIDTH[column.type], Math.min(40, Math.max(column.label.length * 0.9, longest) + 2));
    sheet.getColumn(index + 1).width = width;
    if (column.type !== "text" && column.type !== "link") sheet.getColumn(index + 1).alignment = { horizontal: "right" };
  });

  // The header stays in view; in the mileage report, the vehicle's name too (its days run far to the right).
  sheet.views = [{ state: "frozen", xSplit: table.type === "chilometraggio" ? 1 : 0, ySplit: 1 }];
  sheet.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: table.columns.length } };

  const info = workbook.addWorksheet("Info");
  info.getColumn(1).width = 110;
  info.addRow([table.title]).font = { bold: true, size: 14 };
  info.addRow([`${dayLabel(table.from)} – ${dayLabel(table.to)}`]);
  info.addRow([`${table.rows.length} ${table.rows.length === 1 ? "riga" : "righe"} / filas`]);
  info.addRow([]);
  for (const note of table.notes) info.addRow([note]).alignment = { wrapText: true, vertical: "top" };
  info.addRow([]);
  info.addRow([`OneTrack · ${generatedAt.toISOString().slice(0, 16).replace("T", " ")} UTC`]).font = { color: { argb: "FF6B7280" } };

  return Buffer.from(await workbook.xlsx.writeBuffer());
}
