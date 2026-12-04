const PUBLIC_POST_COLUMNS = [
  'id', 'created_at', 'title', 'category', 'description', 'media_url', 'media_type',
  'title_en', 'title_sw', 'description_en', 'description_sw', 'storage_path', 'published',
  'user_id', 'author_id', 'owner_id', 'username', 'handle', 'author_username', 'author_handle',
];
const PUBLIC_POST_OPTIONAL_COLUMNS = PUBLIC_POST_COLUMNS.filter(column => column !== 'id').concat('extra_info');
const PUBLIC_POST_PAGE_SIZE = 500;

const text = value => {
  if (typeof value !== 'string') return '';
  const cleaned = value.trim();
  if (/^(?:null|undefined)$/i.test(cleaned)) return '';
  return cleaned.replace(/\b(?:null|undefined)\b/gi, '').replace(/\s{2,}/g, ' ').trim();
};

const identityText = value => text(value).replace(/^@+/, '').toLowerCase();
const identityValues = values => values.map(value => {
  if (typeof value !== 'string' && typeof value !== 'number') return '';
  return text(String(value));
}).filter(Boolean);

export function publicPostMatchesProfile(post, profile = {}) {
  if (!post || typeof post !== 'object') return false;
  const author = post.author && typeof post.author === 'object' ? post.author : {};
  const owner = post.owner && typeof post.owner === 'object' ? post.owner : {};
  const profileAuthor = profile.author && typeof profile.author === 'object' ? profile.author : {};
  const profileOwner = profile.owner && typeof profile.owner === 'object' ? profile.owner : {};
  const postIds = identityValues([
    post.profile_owner_id, post.owner_id, post.author_id, post.user_id, post.authorId, author.id, owner.id,
  ]).map(value => value.toLowerCase());
  const profileIds = identityValues([
    profile.id, profile.user_id, profile.author_id, profile.owner_id, profileAuthor.id, profileOwner.id,
  ]).map(value => value.toLowerCase());
  if (postIds.some(value => profileIds.includes(value))) return true;

  const postHandles = [
    post.profile_username, post.username, post.handle, post.author_username, post.author_handle,
    post.authorUsername, post.authorHandle, author.username, author.handle, owner.username, owner.handle,
  ].map(identityText).filter(Boolean);
  const profileHandles = [
    profile.username, profile.handle, profile.author_username, profile.author_handle,
    profileAuthor.username, profileAuthor.handle, profileOwner.username, profileOwner.handle,
  ].map(identityText).filter(Boolean);
  return postHandles.some(value => profileHandles.includes(value));
}

export function portfolioMediaUrl(sb, row) {
  const mediaUrl = text(row.media_url);
  let path = text(row.storage_path) || mediaUrl;
  if (!path) return '';
  if (/^https?:\/\//i.test(path)) {
    let address;
    try { address = new URL(path); }
    catch { return path; }
    const publicStoragePath = address.pathname.match(/\/storage\/v1\/object\/(?:public|sign)\/portfolio\/(.+)$/i);
    if (!publicStoragePath) return path;
    path = publicStoragePath[1];
  } else {
    const publicStoragePath = path.match(/\/storage\/v1\/object\/(?:public|sign)\/portfolio\/(.+)$/i);
    if (publicStoragePath) path = publicStoragePath[1];
    path = path.replace(/^\/?storage\/v1\/object\/(?:public|sign)\/portfolio\//i, '')
      .replace(/^\/?portfolio\//i, '').replace(/^\/+/, '').split(/[?#]/, 1)[0];
  }
  try { path = decodeURIComponent(path); } catch {}
  if (!path) return '';

  const url = sb.storage.from('portfolio').getPublicUrl(path)?.data?.publicUrl;
  return /^https?:\/\//i.test(url || '') ? url : '';
}

export async function loadPublicPosts(sb, {
  publishedOnly = false, limit = Infinity, offset = 0, profile = null, includeCount = false,
} = {}) {
  const required = publishedOnly ? ['id', 'published'] : ['id'];
  let fields = PUBLIC_POST_OPTIONAL_COLUMNS.filter(column => !required.includes(column));
  let profileFilters = profile ? [
    ...(['author_id', 'user_id', 'owner_id'].map(column => [column, text(profile.id)])),
    ...(['username', 'handle', 'author_username', 'author_handle'].map(column => [column, identityText(profile.username)])),
  ].filter(([, value]) => value) : [];
  if (profile && !profileFilters.length) return [];
  const data = [];
  let totalCount = null;
  let cursor = Math.max(0, Number.isSafeInteger(offset) ? offset : 0);
  const maxRows = Number.isSafeInteger(limit) ? Math.max(0, limit) : Infinity;
  while (data.length < maxRows) {
    const pageSize = Math.min(PUBLIC_POST_PAGE_SIZE, maxRows - data.length);
    const columns = [...required, ...fields].join(',');
    let query = sb.from('posts');
    query = includeCount ? query.select(columns, { count: 'exact' }) : query.select(columns);
    if (publishedOnly) query = query.eq('published', true);
    if (profile) {
      const filters = profileFilters.map(([column, value]) => `${column}.eq."${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`);
      query = query.or(filters.join(','));
    }
    query = query.order(fields.includes('created_at') ? 'created_at' : 'id', { ascending: false });
    const result = await query.range(cursor, cursor + pageSize - 1);
    if (!result || typeof result !== 'object') throw new Error('Supabase returned an invalid public posts response.');
    if (!result.error) {
      if (!Array.isArray(result.data)) throw new Error('Supabase returned an invalid public posts response.');
      if (Number.isFinite(result.count)) totalCount = result.count;
      const page = result.data;
      data.push(...page);
      if (page.length < pageSize) break;
      cursor += page.length;
      continue;
    }
    const missingOptional = [...fields, ...profileFilters.map(([column]) => column)].find(column => {
      const message = String(result.error?.message || '');
      return /schema cache|column .* does not exist|could not find the .*column/i.test(message)
        && new RegExp(`\\b${column}\\b`, 'i').test(message);
    });
    if (!missingOptional) throw result.error;
    fields = fields.filter(column => column !== missingOptional);
    profileFilters = profileFilters.filter(([column]) => column !== missingOptional);
    if (profile && !profileFilters.length) return [];
  }

  const posts = data.filter(row => row && row.id != null && !/^(?:null|undefined)$/i.test(String(row.id).trim())).map(row => {
    const url = portfolioMediaUrl(sb, row);
    const mediaType = text(row.media_type) || (/\.(mp4|m4v|mov|webm|ogv|3gp)(\?|#|$)/i.test(url) ? 'video' : url ? 'image' : '');
    const swahili = typeof document !== 'undefined' && document.documentElement.lang === 'sw';
    const title = (swahili ? text(row.title_sw) || text(row.title_en) : text(row.title_en) || text(row.title_sw)) || text(row.title);
    const description = (swahili ? text(row.description_sw) || text(row.description_en) : text(row.description_en) || text(row.description_sw)) || text(row.description);
    return {
      ...row,
      profile_owner_id: row.author_id || row.user_id || row.owner_id || '',
      profile_username: row.username || row.handle || row.author_username || row.author_handle || '',
      id: `public:${String(row.id)}`,
      public_post_id: String(row.id),
      public_post: true,
      author_id: '',
      author_name: 'MilkyWay',
      author: { id: '', name: 'MilkyWay', username: '', avatar: '' },
      audience: 'everyone',
      title,
      description,
      caption: [title, description].filter(Boolean).join('\n'),
      media_url: url,
      media_type: mediaType,
      media: url ? { url, type: mediaType || 'image' } : null,
      createdAt: row.created_at || '',
    };
  });
  return includeCount ? { posts, count: totalCount } : posts;
}
