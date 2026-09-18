type CsvValue = string | number | null;

function cell(value: CsvValue): string {
  if (value === null) return "";
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new RangeError("CSV numbers must be finite; use null for unknown values");
    return String(Number(value.toPrecision(12)));
  }
  const safe = /^[\s]*[=+@-]/.test(value) || /^[\t\r]/.test(value) ? `'${value}` : value;
  return /[",\r\n]/.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe;
}

export function toCsv(headers: readonly string[], rows: readonly (readonly CsvValue[])[]): string {
  if (rows.some(row => row.length !== headers.length)) throw new RangeError("CSV rows must match the header count");
  return [headers, ...rows].map(row => row.map(cell).join(",")).join("\r\n") + "\r\n";
}
