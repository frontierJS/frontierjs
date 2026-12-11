// src/types.ts — Cloudflare's shapes, for the calls this connector makes.

export interface CfEnvelope<T = unknown> {
  success:      boolean
  errors:       { code: number; message: string }[]
  messages:     unknown[]
  result:       T
  result_info?: { page: number; per_page: number; count: number; total_count: number; total_pages: number }
}

export interface CfAccount { id: string; name: string }

/** `status` is Cloudflare's word: `active`, `disabled` or `expired`. `owner` is
 *  whose token it is, which only the endpoint that answered can tell. */
export interface CfTokenStatus { id: string; status: string; expiresOn: string | null; owner: 'account' | 'user' }

/** Why a token is no good here, in the order the composed check finds out:
 *  `refused` Cloudflare does not accept it (or, for an account-owned token,
 *  not for this account id); `inactive` it is known but not `active`;
 *  `noAccess` it works but cannot read this account. */
export type CfTokenProblem = 'refused' | 'inactive' | 'noAccess'
export type CfTokenCheck =
  | { ok: true;  accountName: string; owner: 'account' | 'user' }
  | { ok: false; reason: CfTokenProblem; message: string }

export interface CfZone { id: string; name: string; status: string }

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
