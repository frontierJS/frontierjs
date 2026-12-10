export async function getStaticPaths() {
  return [{ slug: 'hello-world' }, { slug: 'second-post' }]
}
export async function load({ params }) {
  return { post: { title: `Post: ${params.slug}` } }
}
// A dynamic route's pages share one frontmatter, so a per-path <title> has to
// come from somewhere the params are in scope. `head()` is called once per
// emitted path with that path's own `data`.
export function head({ params, data }) {
  return {
    title:       `Read ${params.slug} — the blog`,
    description: `Everything about ${params.slug}.`,
    meta:        [{ property: 'og:title', content: `Read ${params.slug}` }],
    links:       [{ rel: 'canonical', href: `https://x.test/blog/${params.slug}/` }],
    jsonLd:      { '@type': 'BlogPosting', headline: params.slug },
    // One page's own script, as a thank-you page's conversion event is (FJS-D2522).
    scripts:     params.slug === 'second-post' ? [{ src: '/thanks.js', async: true }, { text: "gtag('event', 'conversion')" }] : [],
  }
}
