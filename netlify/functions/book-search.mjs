// Book lookup for the "Log a book" form.
// Tries Google Books first and falls back to Open Library. Both return the same format.
//
// Search engines match whole words, not partial ones. While someone is typing
// "name of the wi", "wi" isn't a word, so searching for it returns noise.
// So we search the title for the finished words only, then put the titles
// that start with exactly what was typed at the top.

const MAX_RESULTS = 8;

export default async (req) => {
  const typed = new URL(req.url).searchParams.get('q')?.trim().replace(/\s+/g, ' ');
  if (!typed || typed.length < 2) return Response.json([]);

  const words = typed.split(' ');
  // The last word is still being typed unless it's the only one
  const searchWords = words.length > 1 ? words.slice(0, -1) : words;

  let results = [];
  try { results = await searchGoogle(searchWords); } catch (err) { console.error(err); }
  if (!results.length) {
    try { results = await searchOpenLibrary(searchWords); } catch (err) { console.error(err); }
  }

  return Response.json(rankAndTrim(results, typed), {
    headers: { 'Cache-Control': 'public, max-age=86400' },
  });
};

// Best matches first: titles starting with what was typed, then titles containing it,
// then everything else. Also drops repeat editions of the same book.
function rankAndTrim(results, typed) {
  const query = typed.toLowerCase();
  const score = (title) => {
    const t = title.toLowerCase();
    if (t.startsWith(query)) return 0;
    if (t.includes(query)) return 1;
    return 2;
  };

  const seen = new Set();
  return results
    .filter((book) => {
      const key = `${book.title}|${book.authors[0] || ''}`.toLowerCase();
      if (!book.title || seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .map((book, i) => ({ book, rank: score(book.title), i }))
    .sort((a, b) => a.rank - b.rank || a.i - b.i) // keeps the search engine's order within each group
    .slice(0, MAX_RESULTS)
    .map(({ book }) => book);
}

async function searchGoogle(words) {
  const url = new URL('https://www.googleapis.com/books/v1/volumes');
  url.search = new URLSearchParams({
    q: words.map((w) => `intitle:${w}`).join(' '), // match the title only, not descriptions
    printType: 'books',
    maxResults: '20',
    key: process.env.GOOGLE_BOOKS_API_KEY,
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
    description: v.description || null,
  }));
}

async function searchOpenLibrary(words) {
  const url = new URL('https://openlibrary.org/search.json');
  url.search = new URLSearchParams({
    title: words.join(' '), // match the title only
    limit: '20',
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
    description: null, // Open Library's search doesn't include descriptions
  }));
}