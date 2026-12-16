const round = (n) => Math.round(n * 1000) / 1000;
const sameId = (a, b) => String(a) === String(b);

function isEligible(entry, cat, year) {
  if (cat.minPages && entry.pages < cat.minPages) return false;
  if (cat.publishedInSeason && entry.publishedYear !== year) return false;
  if (cat.requiresPartner && !entry.discussedWith) return false;
  return true;
}

function isValidChallenge(challenge, rules) {
  return challenge.participants.length >= rules.challengeMinParticipants;
}

export function calculateLeaderboard({ pointSettings, readers, entries, challenges }) {
  const { scoring, rules, categories, year } = pointSettings;
  const catByKey = Object.fromEntries(categories.map((c) => [c.key, c]));

  const rows = readers.map((reader) => {
    const mine = entries
      .filter((e) => sameId(e.readerId, reader._id) && e.pages >= rules.minPages)
      .sort((a, b) => new Date(a.finishedAt) - new Date(b.finishedAt));

    const used = {};
    let base = 0, bonus = 0, pages = 0;
    for (const e of mine) {
      base += scoring.perBook + e.pages * scoring.perPage;
      pages += e.pages;
      const cat = !e.isCarryover && catByKey[e.categoryKey];
      if (cat && isEligible(e, cat, year)) {
        used[cat.key] = (used[cat.key] || 0) + 1;
        if (used[cat.key] <= cat.maxQty) bonus += cat.points;
      }
    }

    let challengePts = 0;
    for (const c of challenges.filter((c) => isValidChallenge(c, rules))) {
      const p = c.participants.find((p) => sameId(p.readerId, reader._id));
      if (p?.status === 'completed') challengePts += scoring.challengeComplete;
      if (p?.status === 'failed') challengePts += scoring.challengeFail;
    }

    return {
      readerId: reader._id,
      name: reader.name,
      books: mine.length,
      pages,
      audiobooks: mine.filter((e) => e.format === 'audio').length,
      base: round(base),
      bonus,
      challenges: challengePts,
      total: round(base + bonus + challengePts),
    };
  });

  rows.sort((a, b) => b.total - a.total);
  rows.forEach((r, i) => {
    r.rank = i > 0 && r.total === rows[i - 1].total ? rows[i - 1].rank : i + 1;
  });
  return rows;
}

// For the "add a book" form: which categories to grey out, and why
export function categoryOptions({ draft, myEntries, season }) {
  return season.categories.map((cat) => {
    const used = myEntries.filter(
      (e) => e.categoryKey === cat.key && !sameId(e._id, draft._id)
    ).length;
    let reason = null;
    if (draft.isCarryover) reason = "Carryover books can't use a category";
    else if (cat.minPages && draft.pages < cat.minPages) reason = `Needs ${cat.minPages}+ pages`;
    else if (cat.publishedInSeason && draft.publishedYear !== season.year)
      reason = `Must be published in ${season.year}`;
    else if (used >= cat.maxQty) reason = `Max reached (${used}/${cat.maxQty})`;
    return { ...cat, disabled: Boolean(reason), reason };
  });
}