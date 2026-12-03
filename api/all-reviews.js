// api/all-reviews.js
//
// Lahat ng star rating (1 to 5) ay ibinabalik. Tinatanggal ang private data.
//
// Query params:
//   per_page, page            - pagination (max 100 per page)
//   product_external_id       - Shopify product ID (optional)
//   rating                    - 1 to 5 (optional) -> ipinapasa sa Judge.me
//   include_total=true        - isama ang total_count

const JUDGEME_API_BASE = 'https://judge.me/api/v1';
const API_TOKEN = process.env.JUDGEME_PRIVATE_API_TOKEN;
const SHOP_DOMAIN = process.env.JUDGEME_SHOP_DOMAIN;

const DEFAULT_PER_PAGE = 10;
const MAX_PER_PAGE = 100;
const MAX_EXTERNAL_ID_LENGTH = 64;

// Mga website na puwedeng tumawag sa API (walang "/" sa dulo).
const ALLOWED_ORIGINS = [
  'https://www.nolters.com',
  'https://nolters.com',
  'http://127.0.0.1:9292', // shopify theme dev
  'http://localhost:9292',
];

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

// Pangalan lang ng reviewer ang inilalabas — walang email, phone, o IP.
// Ang hidden/unpublished/spam ay walang laman, pero nananatili sa listahan
// para hindi magulo ang pagination.
function sanitizeReview(r) {
  if (r.published === false || r.hidden === true || r.curated === 'spam') {
    return {
      id: r.id,
      rating: r.rating,
      product_external_id: r.product_external_id,
      published: false,
      hidden: true,
    };
  }

  const { ip_address, reviewer, pictures, ...rest } = r;

  return {
    ...rest,
    reviewer: { name: reviewer?.name },
    pictures: (pictures || []).filter((p) => !p.hidden),
  };
}

function buildReviewsUrl({ page, perPage, internalProductId, rating }) {
  const url = new URL(`${JUDGEME_API_BASE}/reviews`);
  url.searchParams.set('shop_domain', SHOP_DOMAIN);
  url.searchParams.set('per_page', String(perPage));
  url.searchParams.set('page', String(page));
  if (internalProductId) url.searchParams.set('product_id', internalProductId);
  if (rating) url.searchParams.set('rating', String(rating));
  return url.toString();
}

// Kumukuha ng isang Judge.me page. Ibinabalik ang raw na array ng reviews.
async function fetchJudgeMeReviews(params) {
  const response = await fetch(buildReviewsUrl(params), {
    method: 'GET',
    headers: JUDGEME_HEADERS,
  });

  if (!response.ok) {
    const errorText = await response.text();
    console.error('Judge.me API error:', response.status, errorText);
    const err = new Error('Judge.me request failed');
    err.status = response.status;
    throw err;
  }

  const data = await response.json();
  return Array.isArray(data.reviews) ? data.reviews : [];
}

export default async function handler(req, res) {
  const origin = req.headers.origin;
  if (ALLOWED_ORIGINS.includes(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
  }
  // Para hiwalay ang cache kada origin
  res.setHeader('Vary', 'Origin');

  if (req.method !== 'GET') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  // --- Validation ng query params ---
  const perPage = Math.min(toPositiveInt(req.query.per_page, DEFAULT_PER_PAGE), MAX_PER_PAGE);
  const page = toPositiveInt(req.query.page, 1);
  const includeTotal = firstValue(req.query.include_total) === 'true';

  // rating: 1 to 5 lang. Kapag hindi valid, huwag i-filter.
  const ratingParam = Number.parseInt(firstValue(req.query.rating), 10);
  const rating = Number.isInteger(ratingParam) && ratingParam >= 1 && ratingParam <= 5
    ? ratingParam
    : null;

  let productExternalId = firstValue(req.query.product_external_id);
  if (productExternalId !== undefined) {
    productExternalId = String(productExternalId).trim();
    if (productExternalId.length > MAX_EXTERNAL_ID_LENGTH) {
      return res.status(400).json({ error: 'Invalid product_external_id' });
    }
  }

  const internalProductId = await resolveInternalProductId(productExternalId);

  // Kapag hindi nahanap ang product, huwag ibalik ang reviews ng buong store.
  if (productExternalId && !internalProductId) {
    return res.status(200).json({ current_page: page, per_page: perPage, reviews: [] });
  }

  try {
    // Sabay na tinatawag ang reviews at count para hindi magdagdag ng latency.
    const [raw, totalCount] = await Promise.all([
      fetchJudgeMeReviews({ page, perPage, internalProductId, rating }),
      includeTotal ? fetchTotalCount(internalProductId) : Promise.resolve(null),
    ]);

    const data = {
      current_page: page,
      per_page: perPage,
      reviews: raw.map(sanitizeReview),
    };

    if (totalCount !== null) {
      data.total_count = totalCount;
    }

    res.setHeader('Cache-Control', 's-maxage=300, stale-while-revalidate');
    return res.status(200).json(data);
  } catch (error) {
    if (error.status) {
      return res.status(error.status).json({ error: 'Failed to fetch reviews from Judge.me' });
    }
    console.error('Proxy error:', error);
    return res.status(500).json({ error: 'Internal server error' });
  }
}