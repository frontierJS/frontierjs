// site/content/routes/journey/index.meta.js — the journey's index, built.

import { loadPosts } from '../../data/posts.js'

export const load = async () => ({ posts: await loadPosts('journey') })
