// site/content/routes/updates/index.meta.js — the updates' index, built.

import { loadPosts } from '../../data/posts.js'

export const load = async () => ({ posts: await loadPosts('updates') })
