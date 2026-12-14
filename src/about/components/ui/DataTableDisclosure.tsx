import { ChevronDown } from "lucide-react";

interface DataTableDisclosureProps {
  label?: string;
  headers: readonly string[];
  rows: readonly (readonly string[])[];
}

export function DataTableDisclosure({
  label = "Show the numbers",
  headers,
  rows,
}: DataTableDisclosureProps) {
  return (
    <details className="group mt-4 rounded-[10px] border border-[var(--line)] bg-[var(--well)]">
      <summary className="flex min-h-[42px] cursor-pointer list-none items-center justify-between gap-3 px-4 text-[13.5px] font-medium text-[var(--ink-2)] select-none hover:text-[var(--ink)]">
        <span>{label}</span>
        <ChevronDown
          className="h-4 w-4 shrink-0 text-[var(--ink-3)] transition-transform duration-[var(--motion-feedback)] group-open:rotate-180"
          aria-hidden="true"
        />
      </summary>
      <div className="overflow-x-auto border-t border-[var(--line)]">
        <table className="w-full border-collapse text-left text-[13px] tabular-nums">
          <thead>
            <tr className="border-b border-[var(--line)] bg-[var(--surface)] text-[12px] text-[var(--ink-3)]">
              {headers.map((header) => (
                <th
                  key={header}
                  scope="col"
                  className="px-3.5 py-2.5 font-medium whitespace-nowrap"
                >
                  {header}
                </th>
              ))}
            </tr>
          </thead>
          <tbody className="divide-y divide-[var(--line)]">
            {rows.map((row, rIdx) => (
              <tr key={`${row[0]}-${rIdx}`} className="text-[var(--ink-2)]">
                {row.map((cell, cIdx) =>
                  cIdx === 0 ? (
                    <th
                      key={cIdx}
                      scope="row"
                      className="px-3.5 py-2 font-medium text-[var(--ink)] whitespace-nowrap"
                    >
                      {cell}
                    </th>
                  ) : (
                    <td key={cIdx} className="px-3.5 py-2 whitespace-nowrap">
                      {cell}
                    </td>
                  )
                )}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </details>
  );
}
