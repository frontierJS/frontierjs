// src/types.ts — Cloudflare's shapes, for the calls this connector makes.

export interface CfEnvelope<T = unknown> {
  success:      boolean
  errors:       { code: number; message: string }[]
  messages:     unknown[]
  result:       T
  result_info?: { page: number; per_page: number; count: number; total_count: number; total_pages: number }
}

export interface CfZone { id: string; name: string; status: string; /** the account the zone is in; Workers calls are keyed on it */ account: string | null }

export interface CfRecord {
  id:      string
  type:    string
  name:    string
  content: string
  proxied: boolean
  /** 1 means automatic. */
  ttl:     number
  comment: string | null
}

export interface CfRecordInput { type: string; name: string; content: string; proxied?: boolean; ttl?: number; comment?: string | null }

export interface CfBatchOps { deletes?: { id: string }[]; patches?: ({ id: string } & Partial<CfRecordInput>)[]; posts?: CfRecordInput[] }
export interface CfBatchResult { deletes: CfRecord[]; patches: CfRecord[]; posts: CfRecord[] }

/** Which records to delete. A ref with a `comment` matches only the record carrying exactly that comment. */
export interface CfRecordRef { type: string; name: string; content?: string; comment?: string }

export interface CfAccount { id: string; name: string }
/** An assets-only Worker answers no `fetch` of its own, so it is a `site`. */
export interface CfWorker { name: string; id: string; kind: 'worker' | 'site'; createdAt: string; modifiedAt: string; lastDeployedFrom: string | null }
export interface CfWorkerVersion { id: string; number: number; createdAt: string; source: string | null; author: string | null; message: string | null; triggeredBy: string | null }
export interface CfDeployment { id: string; createdAt: string; source: string | null; author: string | null; message: string | null; versions: { id: string; percent: number }[] }
