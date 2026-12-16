export default async (req) => {
  const q = new URL(req.url).searchParams.get('q')?.trim();
  if (!q || q.length < 2) return Response.json([]);

  let results = [];
  try { results = await searchGoogle(q); } catch (err) { console.error(err); }
  if (!results.length) {
    try { results = await searchOpenLibrary(q); } catch (err) { console.error(err); }
  }
  return Response.json(results, { headers: { 'Cache-Control': 'public, max-age=86400' } });
};

async function searchGoogle(q) {
  const url = new URL('https://www.googleapis.com/books/v1/volumes');
  url.search = new URLSearchParams({
    q, printType: 'books', maxResults: '10', key: process.env.GOOGLE_BOOKS_API_KEY,
  });
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Google Books ${res.status}: ${await res.text()}`);
  const data = await res.json();
  return (data.items || []).map(({ id, volumeInfo: v }) => ({
    source: 'google',
    sourceId: id,
    title: v.subtitle ? `${v.title}: ${v.subtitle}` : v.title,
    authors: v.authors || [],
    pages: v.pageCount || null,
    publishedYear: parseInt(v.publishedDate) || null,
    coverUrl: v.imageLinks?.thumbnail?.replace('http://', 'https://') || null,
  }));
}

async function searchOpenLibrary(q) {
  const url = new URL('https://openlibrary.org/search.json');
  url.search = new URLSearchParams({
    q, limit: '10',
    fields: 'key,title,author_name,number_of_pages_median,first_publish_year,cover_i',
  });
  const res = await fetch(url, { headers: { 'User-Agent': 'Bookball reading tracker' } });
  if (!res.ok) throw new Error(`Open Library ${res.status}`);
  const data = await res.json();
  return (data.docs || []).map((d) => ({
    source: 'openlibrary',
    sourceId: d.key,
    title: d.title,
    authors: d.author_name || [],
    pages: d.number_of_pages_median || null,
    publishedYear: d.first_publish_year || null,
    coverUrl: d.cover_i ? `https://covers.openlibrary.org/b/id/${d.cover_i}-M.jpg` : null,
  }));
}