// count-reviews.js
// Binibilang ang lahat ng reviews mula sa Judge.me API (buong store o per product_external_id).

const JUDGEME_API_BASE = 'https://judge.me/api/v1';
const API_TOKEN = process.env.JUDGEME_PRIVATE_API_TOKEN;
const SHOP_DOMAIN = process.env.JUDGEME_SHOP_DOMAIN;

const PAGE_SIZE = 100;
const MAX_PAGES = 500; // Safety guard para hindi mag-infinite loop
const CONCURRENCY = 3; // Limitadong sabay-sabay na page requests

const JUDGEME_HEADERS = {
  Accept: 'application/json',
  'X-Api-Token': API_TOKEN,
};

function createEmptyRatingBreakdown() {
  return {
    total: 0,
    visible: 0,
    hiddenOrUnpublished: 0,
    byStar: { 5: 0, 4: 0, 3: 0, 2: 0, 1: 0 },
    visibleByStar: { 5: 0, 4: 0, 3: 0, 2: 0, 1: 0 },
  };
}

function isVisibleReview(r) {
  return Boolean(r) && r.published !== false && r.hidden !== true && r.curated !== 'spam';
}

async function resolveInternalProductId(externalId) {
  if (!externalId) return null;

  const lookupUrl = new URL(`${JUDGEME_API_BASE}/products/-1`);
  lookupUrl.searchParams.set('shop_domain', SHOP_DOMAIN);
  lookupUrl.searchParams.set('external_id', String(externalId).trim());

  const res = await fetch(lookupUrl.toString(), {
    method: 'GET',
    headers: JUDGEME_HEADERS,
  });

  if (!res.ok) {
    throw new Error(`Judge.me product lookup failed (${res.status})`);
  }

  const data = await res.json();
  return data?.product?.id ?? data?.id ?? null;
}

async function fetchReviewsPage(page, internalProductId) {
  const url = new URL(`${JUDGEME_API_BASE}/reviews`);
  url.searchParams.set('shop_domain', SHOP_DOMAIN);
  url.searchParams.set('per_page', String(PAGE_SIZE));
  url.searchParams.set('page', String(page));
  if (internalProductId) {
    url.searchParams.set('product_id', String(internalProductId));
  }

  const res = await fetch(url.toString(), {
    method: 'GET',
    headers: JUDGEME_HEADERS,
  });

  if (!res.ok) {
    const bodyText = await res.text();
    throw new Error(`Judge.me reviews fetch failed on page ${page} (${res.status}): ${bodyText}`);
  }

  const data = await res.json();
  return Array.isArray(data?.reviews) ? data.reviews : [];
}

function tallyReviews(reviews, stats, seenIds) {
  for (const r of reviews) {
    if (!r) continue;

    // Iwasan ang duplicate kung sakaling mag-overlap ang pagination
    if (r.id != null) {
      if (seenIds.has(r.id)) continue;
      seenIds.add(r.id);
    }

    stats.total += 1;

    const star = Number.parseInt(r.rating, 10);
    const validStar = star >= 1 && star <= 5 ? star : null;
    if (validStar) {
      stats.byStar[validStar] += 1;
    }

    if (isVisibleReview(r)) {
      stats.visible += 1;
      if (validStar) {
        stats.visibleByStar[validStar] += 1;
      }
    } else {
      stats.hiddenOrUnpublished += 1;
    }
  }
}

export async function countAllReviews({ productExternalId } = {}) {
  if (!API_TOKEN || !SHOP_DOMAIN) {
    throw new Error('Missing JUDGEME_PRIVATE_API_TOKEN or JUDGEME_SHOP_DOMAIN environment variables');
  }

  let internalProductId = null;
  if (productExternalId) {
    internalProductId = await resolveInternalProductId(productExternalId);
    if (!internalProductId) {
      return {
        scope: 'product',
        productExternalId: String(productExternalId),
        foundProduct: false,
        pagesFetched: 0,
        ...createEmptyRatingBreakdown(),
      };
    }
  }

  const stats = createEmptyRatingBreakdown();
  const seenIds = new Set();

  // Kunin muna ang page 1 para malaman kung may laman at kung kailangan pa ng kasunod
  const firstPageReviews = await fetchReviewsPage(1, internalProductId);
  tallyReviews(firstPageReviews, stats, seenIds);

  let pagesFetched = 1;
  let reachedEnd = firstPageReviews.length < PAGE_SIZE;
  let nextPage = 2;

  while (!reachedEnd && nextPage <= MAX_PAGES) {
    const batchPages = [];
    while (batchPages.length < CONCURRENCY && nextPage <= MAX_PAGES) {
      batchPages.push(nextPage);
      nextPage += 1;
    }

    const results = await Promise.all(
      batchPages.map((p) => fetchReviewsPage(p, internalProductId))
    );

    for (const pageReviews of results) {
      pagesFetched += 1;
      tallyReviews(pageReviews, stats, seenIds);
      if (pageReviews.length < PAGE_SIZE) {
        reachedEnd = true;
      }
    }
  }

  return {
    scope: internalProductId ? 'product' : 'store',
    productExternalId: productExternalId ? String(productExternalId) : null,
    internalProductId,
    pagesFetched,
    hitPageCap: !reachedEnd && nextPage > MAX_PAGES,
    ...stats,
  };
}

// Kapag pinatakbo nang direkta via CLI: `node count-reviews.js [product_external_id]`
const isDirectRun =
  typeof process !== 'undefined' &&
  Array.isArray(process.argv) &&
  process.argv[1] &&
  process.argv[1].endsWith('count-reviews.js');

if (isDirectRun) {
  const cliProductId = process.argv[2] || '';
  countAllReviews({ productExternalId: cliProductId })
    .then((summary) => {
      console.log(JSON.stringify(summary, null, 2));
    })
    .catch((err) => {
      console.error(err);
      process.exitCode = 1;
    });
}