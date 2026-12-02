// api/featured-reviews.js
//
// Nagbabalik ng reviews na 3 to 5 stars lang.
// Ginagamit ito para sa "featured" section sa site.

const JUDGEME_API_BASE = 'https://judge.me/api/v1';
const API_TOKEN = process.env.JUDGEME_PRIVATE_API_TOKEN;
const SHOP_DOMAIN = process.env.JUDGEME_SHOP_DOMAIN;

// Minimum na rating na gusto nating ipakita
const MIN_RATING = 3;

const DEFAULT_PER_PAGE = 10;
const MAX_PER_PAGE = 100;
const MAX_EXTERNAL_ID_LENGTH = 64;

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

// Helper: resolve external product id -> internal Judge.me product id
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
      console.warn('Judge.me product lookup failed:', res.status);
      return null;
    }

    const data = await res.json();
    return data?.product?.id ?? data?.id ?? null;
  } catch (err) {
    console.warn('Judge.me product lookup error:', err);
    return null;
  }
}

// Kabuuang count (hindi filtered)
async function fetchTotalCount(internalProductId) {
  try {
    const countUrl = new URL(`${JUDGEME_API_BASE}/reviews/count`);
    countUrl.searchParams.set('shop_domain', SHOP_DOMAIN);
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
  if (req.method !== 'GET') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  // Validation ng query params
  const perPage = Math.min(toPositiveInt(req.query.per_page, DEFAULT_PER_PAGE), MAX_PER_PAGE);
  const page = toPositiveInt(req.query.page, 1);
  const includeTotal = firstValue(req.query.include_total) === 'true';

  let productExternalId = firstValue(req.query.product_external_id);
  if (productExternalId !== undefined) {
    productExternalId = String(productExternalId).trim();
    if (productExternalId.length > MAX_EXTERNAL_ID_LENGTH) {
      return res.status(400).json({ error: 'Invalid product_external_id' });
    }
  }

  // I-resolve muna ang product id kung meron
  const internalProductId = await resolveInternalProductId(productExternalId);

  const url = new URL(`${JUDGEME_API_BASE}/reviews`);
  url.searchParams.set('shop_domain', SHOP_DOMAIN);
  url.searchParams.set('per_page', String(perPage));
  url.searchParams.set('page', String(page));
  if (internalProductId) url.searchParams.set('product_id', internalProductId);

  try {
    // Sabay na tinatawag ang reviews at count para hindi magdagdag ng latency
    const [response, totalCount] = await Promise.all([
      fetch(url.toString(), { method: 'GET', headers: JUDGEME_HEADERS }),
      includeTotal ? fetchTotalCount(internalProductId) : Promise.resolve(null),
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

    // ✅ Filter: 3 to 5 stars lang
    data.reviews = (Array.isArray(data.reviews) ? data.reviews : []).filter(
      (r) => Number(r.rating) >= MIN_RATING
    );

    if (totalCount !== null) {
      data.total_count = totalCount;
    }

    res.setHeader('Cache-Control', 's-maxage=300, stale-while-revalidate');
    return res.status(200).json(data);
  } catch (error) {
    console.error('Proxy error:', error);
    return res.status(500).json({ error: 'Internal server error' });
  }
}