// OR-71: which Mercurial transactions `origin hooks hg-rewrite` handles. Kept
// apart, with no imports, so the hook's early exit loads nothing else: the
// `txnclose` hook runs after every transaction, plain `hg commit` and `hg pull`
// included (E1: ~33 ms cold start for the early exit).
//
// E1 (hg 7.2.4): amend → `amend`; rebase and `pull --rebase` → `rebase`, then
// `cleanup`; histedit → `commit`…, then `cleanup`; graft → `commit` only, so a
// graft comes through the `post-graft` command hook instead (OR-71 R1: it runs
// only for `hg graft`, after its commits; HG_HOOKTYPE=post-graft on hg 7.2.4).
// `strip`, `repair`, `commit` and `pull\n<url>` are left alone.
export const HG_REWRITE_TXN_NAMES: readonly string[] = ['amend', 'rebase', 'cleanup'];

/** The transaction's name when it is one the rewrite hook handles, else null. Only the first line counts. */
export function hgRewriteTxn(env: NodeJS.ProcessEnv): string | null {
  const first = String(env.HG_TXNNAME ?? '').split('\n')[0].trim();
  return HG_REWRITE_TXN_NAMES.includes(first) ? first : null;
}

/** OR-71 R1: `post-graft` for the graft command hook, the transaction's name for amend/rebase/cleanup, else null. */
export function hgRewriteTrigger(env: NodeJS.ProcessEnv): string | null {
  if (env.HG_HOOKTYPE === 'post-graft') return 'post-graft';
  return hgRewriteTxn(env);
}
