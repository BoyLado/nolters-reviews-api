// api/reviews.js
//
// Proxy papunta sa Judge.me reviews API, may optional na rating filter.

const JUDGEME_API_BASE = 'https://judge.me/api/v1';
const API_TOKEN = process.env.JUDGEME_PRIVATE_API_TOKEN;
const SHOP_DOMAIN = process.env.JUDGEME_SHOP_DOMAIN;

const DEFAULT_PER_PAGE = 10;
const MAX_PER_PAGE = 100;
const MAX_EXTERNAL_ID_LENGTH = 64;

// Token sa header lang — hindi na sa query string, para hindi ma-log sa URLs.
const JUDGEME_HEADERS = {
  'Accept': 'application/json',
  'X-Api-Token': API_TOKEN,
};

// Kung inulit ang query param (?page=1&page=2), array ang lalabas — kunin ang una.
function firstValue(value) {
  return Array.isArray(value) ? value[0] : value;
}

// Gawing positive integer; kung hindi valid, ibalik ang fallback.
function toPositiveInt(value, fallback) {
  const n = Number.parseInt(firstValue(value), 10);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

// Rating ay dapat 1–5 lang; kung hindi valid, ibalik ang null.
function toRating(value) {
  const n = Number.parseInt(firstValue(value), 10);
  return Number.isInteger(n) && n >= 1 && n <= 5 ? n : null;
}

async function resolveInternalProductId(externalId) {
  if (!externalId) return null;

  try {
    const lookupUrl = new URL(`${JUDGEME_API_BASE}/products/-1`);
    lookupUrl.searchParams.set('shop_domain', SHOP_DOMAIN);
    lookupUrl.searchParams.set('external_id', externalId);

    const res = await fetch(lookupUrl.toString(), {
      method: 'GET',
      headers: JUDGEME_HEADERS,
    });

    if (!res.ok) {
      console.warn('Judge.me product lookup failed with status:', res.status);
      return null;
    }

    const data = await res.json();
    // Ang /products/-1 response ay may product object na may internal "id"
    return data?.product?.id ?? data?.id ?? null;
  } catch (err) {
    // Hindi critical — mag-fallback sa store reviews
    console.warn('Judge.me product lookup error:', err);
    return null;
  }
}

async function fetchTotalCount(internalProductId, rating) {
  try {
    const countUrl = new URL(`${JUDGEME_API_BASE}/reviews/count`);
    countUrl.searchParams.set('shop_domain', SHOP_DOMAIN);
    if (rating) countUrl.searchParams.set('rating', rating);
    if (internalProductId) countUrl.searchParams.set('product_id', internalProductId);

    const countRes = await fetch(countUrl.toString(), {
      method: 'GET',
      headers: JUDGEME_HEADERS,
    });

    if (!countRes.ok) return null;

    const countData = await countRes.json();
    return typeof countData.count === 'number' ? countData.count : null;
  } catch (countErr) {
    console.warn('Judge.me count fetch failed:', countErr);
    return null;
  }
}

export default async function handler(req, res) {
  // 1. GET lang ang tinatanggap
  if (req.method !== 'GET') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  // 2. Validation ng query params
  const perPage = Math.min(toPositiveInt(req.query.per_page, DEFAULT_PER_PAGE), MAX_PER_PAGE);
  const page = toPositiveInt(req.query.page, 1);
  const includeTotal = firstValue(req.query.include_total) === 'true';

  const rawRating = firstValue(req.query.rating);
  const rating = toRating(rawRating);
  if (rawRating !== undefined && rawRating !== '' && rating === null) {
    return res.status(400).json({ error: 'rating must be an integer from 1 to 5' });
  }

  let productExternalId = firstValue(req.query.product_external_id);
  if (productExternalId !== undefined) {
    productExternalId = String(productExternalId).trim();
    if (productExternalId.length > MAX_EXTERNAL_ID_LENGTH) {
      return res.status(400).json({ error: 'Invalid product_external_id' });
    }
  }

  // 3. I-resolve ang external ID sa internal Judge.me ID
  const internalProductId = await resolveInternalProductId(productExternalId);

  // 4. I-set up ang URL para sa /reviews
  const url = new URL(`${JUDGEME_API_BASE}/reviews`);
  url.searchParams.set('shop_domain', SHOP_DOMAIN);
  url.searchParams.set('per_page', String(perPage));
  url.searchParams.set('page', String(page));
  if (rating) url.searchParams.set('rating', rating);
  if (internalProductId) url.searchParams.set('product_id', internalProductId);

  try {
    // 5. Sabay na tinatawag ang reviews at count para hindi magdagdag ng latency
    const [response, totalCount] = await Promise.all([
      fetch(url.toString(), { method: 'GET', headers: JUDGEME_HEADERS }),
      includeTotal ? fetchTotalCount(internalProductId, rating) : Promise.resolve(null),
    ]);

    if (!response.ok) {
      const errorText = await response.text();
      // Sa server logs lang ang buong detalye; hindi ibinabalik sa client.
      console.error('Judge.me API error:', response.status, errorText);
      return res.status(response.status).json({
        error: 'Failed to fetch reviews from Judge.me',
      });
    }

    const data = await response.json();

    if (totalCount !== null) {
      data.total_count = totalCount;
    }

    // 6. Ibalik ang data sa client
    res.setHeader('Cache-Control', 's-maxage=300, stale-while-revalidate');
    return res.status(200).json(data);
  } catch (error) {
    console.error('Proxy error:', error);
    return res.status(500).json({ error: 'Internal server error' });
  }
}