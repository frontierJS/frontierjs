// A stand-in for site-kit's resolveSite: the Sierra config the wrangler config is written from.
export async function resolveSite() {
  return { sierra: { siteUrl: 'https://fixture.example', outDir: 'dist' } }
}
