/** @jsxImportSource @hono/hono/jsx */
import type { FC } from "@hono/hono/jsx";
import type { ModerationRecord, ModerationStatus } from "../db/moderation.ts";
import {
  AdminLayout,
  Badge,
  DangerButton,
  EmptyState,
  formatDate,
  PageHeader,
  Pagination,
  SecondaryButton,
  Table,
  Tbody,
  Td,
  Th,
  Thead,
  truncateHash,
} from "./layout.tsx";

const PAGE_SIZE = 50;

function statusColor(status: ModerationStatus): string {
  switch (status) {
    case "flagged":
      return "red";
    case "error":
      return "yellow";
    case "approved":
      return "green";
    default:
      return "blue";
  }
}

function scoreClass(score: number | null): string {
  if (score === null) return "text-gray-500";
  if (score >= 0.8) return "text-red-400";
  if (score >= 0.5) return "text-yellow-400";
  return "text-green-400";
}

interface ModerationPageProps {
  records: ModerationRecord[];
  total: number;
  page: number;
  statusFilter: ModerationStatus | "";
  counts: Record<ModerationStatus, number>;
  enabled: boolean;
  threshold: number;
}

export const ModerationPage: FC<ModerationPageProps> = (
  { records, total, page, statusFilter, counts, enabled, threshold },
) => {
  const baseUrl = statusFilter ? `/admin/moderation?status=${statusFilter}` : "/admin/moderation";

  return (
    <AdminLayout title="Moderation" section="moderation">
      <PageHeader
        title="Moderation"
        subtitle={enabled
          ? `Background public-media scanner is active. Explicit-content threshold: ${threshold.toFixed(2)}.`
          : "Background scanning is disabled. Existing quarantines remain enforced until reviewed."}
      />

      {!enabled && (
        <div class="mb-4 rounded-lg border border-yellow-900 bg-yellow-950/40 px-4 py-3 text-sm text-yellow-200">
          Enable moderation in the StartOS configuration action to scan existing and newly uploaded public images and videos.
        </div>
      )}

      <div class="mb-4 flex flex-wrap gap-2">
        <a
          href="/admin/moderation"
          class={!statusFilter
            ? "px-3 py-2 rounded text-xs font-medium bg-purple-700 text-white"
            : "px-3 py-2 rounded text-xs font-medium bg-gray-800 text-gray-400 hover:bg-gray-700 hover:text-white transition-colors"}
        >
          All {counts.pending + counts.flagged + counts.error + counts.approved}
        </a>
        {(["flagged", "pending", "error", "approved"] as const).map((status) => (
          <a
            key={status}
            href={`/admin/moderation?status=${status}`}
            class={statusFilter === status
              ? "px-3 py-2 rounded text-xs font-medium bg-purple-700 text-white capitalize"
              : "px-3 py-2 rounded text-xs font-medium bg-gray-800 text-gray-400 hover:bg-gray-700 hover:text-white transition-colors capitalize"}
          >
            {status} {counts[status]}
          </a>
        ))}
      </div>

      {records.length === 0 ? <EmptyState message="No moderation records match this filter." /> : (
        <>
          <Table>
            <Thead>
              <tr>
                <Th>Status</Th>
                <Th>Blob</Th>
                <Th>Uploader</Th>
                <Th>Score</Th>
                <Th>Labels</Th>
                <Th>Updated</Th>
                <Th>Actions</Th>
              </tr>
            </Thead>
            <Tbody>
              {records.map((record) => {
                const mediaUrl = `/admin/api/moderation/${record.id}/media`;
                return (
                  <tr key={record.id} class="hover:bg-gray-900 transition-colors align-top">
                    <Td label="Status">
                      <Badge color={statusColor(record.status)}>{record.status}</Badge>
                    </Td>
                    <Td label="Blob" mono>
                      <a
                        href={`/admin/blobs/${record.blob}`}
                        class="text-purple-400 hover:text-purple-300 hover:underline"
                        title={record.blob}
                      >
                        {truncateHash(record.blob)}
                      </a>
                      <div class="mt-1 text-[11px] text-gray-500">{record.type ?? "unknown type"}</div>
                    </Td>
                    <Td label="Uploader" mono>
                      <a
                        href={`/admin/users/${record.pubkey}`}
                        class="text-purple-400 hover:text-purple-300 hover:underline"
                        title={record.pubkey}
                      >
                        {truncateHash(record.pubkey)}
                      </a>
                    </Td>
                    <Td label="Score">
                      <span class={`font-mono ${scoreClass(record.score)}`}>
                        {record.score === null ? "—" : record.score.toFixed(3)}
                      </span>
                    </Td>
                    <Td label="Labels">
                      <div class="max-w-xs space-y-1">
                        {record.labels?.slice(0, 4).map((label, index) => (
                          <div key={`${record.id}-${index}`} class="text-xs text-gray-400">
                            {label.frame ? `Frame ${label.frame}: ` : ""}
                            {label.class} <span class="font-mono">{label.score.toFixed(2)}</span>
                          </div>
                        )) ?? <span class="text-gray-600">—</span>}
                        {record.detail && <div class="text-[11px] text-gray-600">{record.detail}</div>}
                      </div>
                    </Td>
                    <Td label="Updated">{formatDate(record.updated)}</Td>
                    <Td label="Actions">
                      <div class="flex justify-end gap-2 flex-wrap">
                        <a
                          href={mediaUrl}
                          target="_blank"
                          rel="noreferrer"
                          class="inline-flex min-h-11 items-center rounded border border-gray-700 bg-gray-800 px-3 py-2 text-xs font-medium text-gray-300 hover:bg-gray-700 hover:text-white sm:min-h-0 sm:px-2.5 sm:py-1"
                        >
                          Review media
                        </a>
                        {record.status !== "approved" && (
                          <SecondaryButton
                            onclick={`adminAction('/admin/api/moderation/${record.id}/approve','POST','Approve this blob and make it public?')`}
                          >
                            Approve
                          </SecondaryButton>
                        )}
                        {(record.status === "error" || record.status === "approved") && (
                          <SecondaryButton
                            onclick={`adminAction('/admin/api/moderation/${record.id}/retry','POST','Queue this blob for another scan?')`}
                          >
                            Rescan
                          </SecondaryButton>
                        )}
                        <DangerButton
                          onclick={`adminAction('/admin/api/moderation/${record.id}/delete-blob','POST','Delete this blob permanently? This cannot be undone.')`}
                        >
                          Delete
                        </DangerButton>
                      </div>
                    </Td>
                  </tr>
                );
              })}
            </Tbody>
          </Table>
          <Pagination page={page} total={total} pageSize={PAGE_SIZE} baseUrl={baseUrl} />
        </>
      )}
    </AdminLayout>
  );
};
