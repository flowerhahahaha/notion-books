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
      'Notion-Version': '2025-09-03',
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
  return {
    id: page.id,
    title: readText(p['书名']),
    author: readText(p['作者']),
    type: p['类型']?.select?.name ?? '',
    topics: p['主题']?.multi_select?.map(option => option.name) ?? [],
    platform: p['平台']?.select?.name ?? '',
    rating: p['评分']?.select?.name ?? '',
    review: readText(p['简评']),
    status: readText(p['阅读状态']),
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

async function getSource(databaseId) {
  const database = await notion('/databases/' + encodeURIComponent(databaseId));
  if (database.data_sources?.length !== 1) {
    throw fail(400, '请使用仅含一个数据源的 Notion 读书数据库。');
  }
  const id = database.data_sources[0].id;
  const source = await notion('/data_sources/' + id);
  const expected = {
    '书名': ['title', 'rich_text'],
    '作者': ['rich_text'],
    '类型': ['select'],
    '主题': ['multi_select'],
    '平台': ['select'],
    '评分': ['select'],
    '简评': ['rich_text'],
    '阅读状态': ['rich_text'],
  };
  for (const [name, types] of Object.entries(expected)) {
    if (!types.includes(source.properties?.[name]?.type)) {
      throw fail(400, '请检查 Notion 的「' + name + '」字段名称和类型。');
    }
  }
  return { id, properties: source.properties };
}

async function queryBooks(sourceId) {
  const books = [];
  let cursor;
  do {
    const data = await notion('/data_sources/' + sourceId + '/query', 'POST', {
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
  if ([book.type, book.platform, ...book.topics].some(value => value.includes(',') || value.length > 100)) {
    throw fail(400, '类型、平台和主题的单个选项须在 100 字以内，且不能含英文逗号。');
  }
  if ([book.title,book.author,book.review].some(value => value.length > 2000) || book.topics.length > 100) {
    throw fail(400, '书名、作者和简评各最多 2000 字，主题最多 100 项。');
  }
  if (book.id && !/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(book.id)) {
    throw fail(400, '书籍 ID 格式有误。');
  }
  return book;
}

function toProperties(book, schema) {
  const text = value => value ? [{ text: { content: value } }] : [];
  const select = value => value ? { name: value } : null;
  const properties = {
    '书名': { [schema['书名'].type]: text(book.title) },
    '作者': { rich_text: text(book.author) },
    '类型': { select: select(book.type) },
    '主题': { multi_select: book.topics.map(name => ({ name })) },
    '平台': { select: select(book.platform) },
    '评分': { select: select(book.rating) },
    '简评': { rich_text: text(book.review) },
    '阅读状态': { rich_text: text(book.status) },
  };
  if (!book.id && schema['书名'].type !== 'title') {
    const titleProperty = Object.keys(schema).find(name => schema[name].type === 'title');
    if (titleProperty) properties[titleProperty] = { title: text(book.title) };
  }
  return properties;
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
    const source = await getSource(databaseId);
    if (!book) return res.status(200).json({ books: await queryBooks(source.id) });

    const properties = toProperties(book, source.properties);
    let page;
    if (book.id) {
      const existing = await notion('/pages/' + book.id);
      if (existing.parent?.data_source_id !== source.id) {
        throw fail(404, '在读书数据库中未找到这本书。');
      }
      page = await notion('/pages/' + book.id, 'PATCH', { properties });
    } else {
      page = await notion('/pages', 'POST', {
        parent: { type: 'data_source_id', data_source_id: source.id },
        properties,
      });
    }
    return res.status(200).json({ book: readBook(page) });
  } catch (error) {
    return res.status(error.status ?? 502).json({ error: error.status ? error.message : '连接 Notion 失败，请稍后再试。' });
  }
};
