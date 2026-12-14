import type { ResponseHeader } from '@/types'

interface HeadersTableProps {
  headers: readonly ResponseHeader[]
}

export function HeadersTable({ headers }: HeadersTableProps) {
  if (headers.length === 0) {
    return (
      <div className="flex h-full items-center justify-center p-6 text-center">
        <div>
          <p className="text-xs font-medium text-text-primary">No response headers</p>
          <p className="mt-1 text-[11px] text-text-muted">
            The server did not return any headers for this response.
          </p>
        </div>
      </div>
    )
  }

  return (
    <div className="h-full overflow-auto">
      <table className="w-full table-fixed border-collapse text-left text-xs">
        <caption className="sr-only">Response headers</caption>
        <colgroup>
          <col className="w-[34%]" />
          <col className="w-[66%]" />
        </colgroup>
        <thead className="sticky top-0 z-10 bg-surface-1">
          <tr className="border-b border-border-subtle text-[10px] uppercase tracking-wide text-text-muted">
            <th scope="col" className="px-3 py-2 font-medium">
              Name
            </th>
            <th scope="col" className="px-3 py-2 font-medium">
              Value
            </th>
          </tr>
        </thead>
        <tbody>
          {headers.map((header, index) => (
            <tr
              key={`${header.name}-${index}`}
              className="border-b border-border-subtle/60 align-top transition-colors hover:bg-surface-1/60"
            >
              <td className="break-all px-3 py-1.5 font-mono text-text-muted">{header.name}</td>
              <td className="break-all px-3 py-1.5 font-mono text-text-primary">{header.value}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}
