const NOTION_API = 'https://api.notion.com/v1';
const RATINGS = ['夯', '顶级', '人上人', 'NPC', '拉完了'];

function fail(status, message) {
  return Object.assign(new Error(message), { status });
}

async function notion(path, method = 'GET', body) {
  const response = await fetch(NOTION_API + path, {
    method,
    headers: {
      Authorization: 'Bearer ' + process.env.NOTION_TOKEN,
      'Notion-Version': '2022-06-28',
      'Content-Type': 'application/json',
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const result = await response.json();
  if (!response.ok) {
    const message = result.code === 'object_not_found'
      ? '找不到 Notion 数据库或记录，请确认数据库 ID，并把数据库共享给集成。'
      : result.message || 'Notion 请求失败';
    throw fail(response.status, message);
  }
  return result;
}

function readText(property) {
  return (property?.title ?? property?.rich_text ?? [])
    .map(part => part.plain_text ?? part.text?.content ?? '').join('');
}

function readBook(page) {
  const p = page.properties;
  const statusProp = p['阅读状态'];
  let statusText = '';
  if (statusProp?.type === 'number') statusText = String(statusProp.number ?? '');
  else if (statusProp?.type === 'rich_text') statusText = readText(statusProp);

  return {
    id: page.id,
    title: readText(p['书名']),
    author: readText(p['作者']),
    type: p['类型']?.select?.name ?? '',
    topics: p['主题']?.multi_select?.map(option => option.name) ?? [],
    platform: p['平台']?.select?.name ?? '',
    rating: p['评分']?.select?.name ?? '',
    review: readText(p['简评']),
    status: statusText,
  };
}

function validStatus(value) {
  if (['0', '1', '2'].includes(value)) return true;
  const match = /^(\d+)\s*\/\s*(\d+)$/.exec(value);
  if (!match) return false;
  const current = Number(match[1]);
  const total = Number(match[2]);
  return Number.isSafeInteger(current) && Number.isSafeInteger(total) && total > 0 && current <= total;
}

async function queryBooks(databaseId) {
  const books = [];
  let cursor;
  do {
    const data = await notion('/databases/' + databaseId + '/query', 'POST', {
      page_size: 100,
      start_cursor: cursor,
    });
    for (const page of data.results) {
      if (page.object === 'page') books.push(readBook(page));
    }
    cursor = data.has_more ? data.next_cursor : undefined;
  } while (cursor);
  return books;
}

function readInput(input) {
  let body = input;
  if (typeof body === 'string') {
    try { body = JSON.parse(body); }
    catch { throw fail(400, '请求体格式有误。'); }
  }
  const text = key => typeof body?.[key] === 'string' ? body[key].trim() : '';
  const book = {
    id: text('id'),
    title: text('title'),
    author: text('author'),
    type: text('type'),
    topics: Array.isArray(body?.topics)
      ? [...new Set(body.topics.filter(value => typeof value === 'string').map(value => value.trim()).filter(Boolean))]
      : [],
    platform: text('platform'),
    rating: text('rating'),
    review: text('review'),
    status: text('status').replace(/／/g, '/'),
  };
  if (!book.title) throw fail(400, '请填写书名。');
  if (!validStatus(book.status)) throw fail(400, '阅读状态请输入 0、1、2 或当前页/总页数。');
  if (book.rating && !RATINGS.includes(book.rating)) throw fail(400, '不支持此评分。');
  return book;
}

function toProperties(book) {
  const text = value => value ? [{ text: { content: value } }] : [];
  const select = value => value ? { name: value } : null;
  
  // 计算阅读状态的数字 (兼容 0/1/2 或 123/345 这种进度)
  let statusNumber = null;
  if (['0', '1', '2'].includes(book.status)) {
    statusNumber = parseInt(book.status, 10);
  } else {
    const match = /^(\d+)\s*\/\s*(\d+)$/.exec(book.status);
    if (match) {
      const current = Number(match[1]);
      const total = Number(match[2]);
      if (total > 0) statusNumber = Math.round((current / total) * 100); // 自动算百分比
    }
  }

  return {
    '书名': { rich_text: text(book.title) },        // 修正：适配你的文本(rich_text)书名
    '作者': { rich_text: text(book.author) },
    '类型': { select: select(book.type) },
    '主题': { multi_select: book.topics.map(name => ({ name })) },
    '平台': { select: select(book.platform) },
    '评分': { select: select(book.rating) },
    '简评': { rich_text: text(book.review) },
    '阅读状态': { number: statusNumber },           // 修正：适配你的数字(number)状态
  };
}
module.exports = async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'GET' && req.method !== 'POST') {
    res.setHeader('Allow', 'GET, POST');
    return res.status(405).json({ error: '不支持的请求方法。' });
  }

  const databaseId = process.env.NOTION_DATABASE_ID?.trim();
  if (!process.env.NOTION_TOKEN?.trim() || !databaseId) {
    return res.status(500).json({ error: '请配置 NOTION_TOKEN 和 NOTION_DATABASE_ID。' });
  }

  try {
    const book = req.method === 'POST' ? readInput(req.body) : null;
    if (!book) return res.status(200).json({ books: await queryBooks(databaseId) });

    const properties = toProperties(book);
    let page;
    if (book.id) {
      page = await notion('/pages/' + book.id, 'PATCH', { properties });
    } else {
      page = await notion('/pages', 'POST', {
        parent: { database_id: databaseId },
        properties,
      });
    }
    return res.status(200).json({ book: readBook(page) });
  } catch (error) {
    return res.status(error.status ?? 502).json({ error: error.status ? error.message : '连接 Notion 失败，请稍后再试。' });
  }
};
