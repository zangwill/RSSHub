import { load } from 'cheerio';
import pMap from 'p-map';

import { config } from '@/config';
import InvalidParameterError from '@/errors/types/invalid-parameter';
import type { DataItem } from '@/types';
import got from '@/utils/got';
import logger from '@/utils/logger';
import ofetch from '@/utils/ofetch';
import { parseDate } from '@/utils/time';

interface RequestHeaders {
    cookie?: string;
}

interface TorrentState {
    token?: string;
}

const headers: RequestHeaders = {};
const hasCookie = config.ehentai.ipb_member_id && config.ehentai.ipb_pass_hash && config.ehentai.sk;
const fromEx = hasCookie && config.ehentai.igneous;
if (hasCookie) {
    if (fromEx) {
        const { ipb_member_id: memberId, ipb_pass_hash: passHash, sk, igneous } = config.ehentai;
        headers.cookie = `ipb_member_id=${memberId};ipb_pass_hash=${passHash};sk=${sk};igneous=${igneous}`;
    } else {
        const { ipb_member_id: memberId, ipb_pass_hash: passHash, sk } = config.ehentai;
        headers.cookie = `ipb_member_id=${memberId};ipb_pass_hash=${passHash};sk=${sk}`;
    }
}

if (config.ehentai.star) {
    headers.cookie = `${headers.cookie};star=${config.ehentai.star}`;
}

const galleryHosts = new Set(['e-hentai.org', 'exhentai.org']);

// only send the cookie to the gallery site itself
function isGalleryUrl(url: string, includeSubdomains = false) {
    try {
        const { protocol, hostname } = new URL(url);
        return protocol === 'https:' && (galleryHosts.has(hostname) || (includeSubdomains && [...galleryHosts].some((host) => hostname.endsWith(`.${host}`))));
    } catch {
        return false;
    }
}

function ehgot(url) {
    return fromEx ? got({ method: 'get', url: `https://exhentai.org/${url}`, headers }) : got({ method: 'get', url: `https://e-hentai.org/${url}`, headers });
}

function getThumbnail(cache, thumbnailUrl) {
    return cache.tryGet(`ehentai:thumbnail:${thumbnailUrl}`, async () => {
        try {
            const buffer = await ofetch.raw<ArrayBuffer, 'arrayBuffer'>(thumbnailUrl, { responseType: 'arrayBuffer', headers: headers.cookie && isGalleryUrl(thumbnailUrl, true) ? { Cookie: headers.cookie } : undefined });
            const data = Buffer.from(buffer._data!).toBase64();
            return `data:${buffer.headers.get('content-type')};base64,${data}`;
        } catch (error) {
            logger.warn('Cannot download thumbnail: ' + thumbnailUrl, error);
            return thumbnailUrl;
        }
    });
}

// "m" for Minimal, "p" for Minimal+, "l" for Compact, "e" for Extended, "t" for Thumbnail
// selector of the tag list, used to pick up the highlighted (My Tags) entries
const myTagsSelectors: Record<string, string> = {
    m: 'td.gl3c.glname div.gt',
    p: 'td.gl3c.glname div.gt',
    l: 'td.gl3c.glname div.gt',
    e: 'table div[title]',
    t: 'div.gl6t .gt',
};

function parseElement($, element, layout: string, includeBittorrent: string | boolean, includeMyTags: string | boolean = false) {
    const el = $(element);
    const title = el.find('.glink').html();
    const rawDate = el.find('div[id^="posted_"]').text();
    const pubDate = rawDate ? parseDate(rawDate, 0) : undefined;
    let linkElement;
    let imageElement;
    // match layout
    if ('mpl'.includes(layout)) {
        // Minimal, Minimal+, Compact
        linkElement = el.find('td[class^="gl3"] a');
        imageElement = el.find('td[class^=gl2] div.glthumb div img');
    } else if (layout === 'e') {
        // Extended
        linkElement = el.find('td[class^="gl1"] a');
        imageElement = linkElement.find('img');
    } else if (layout === 't') {
        // Thumbnail
        linkElement = el.find('div[class^="gl3t"] a');
        imageElement = linkElement.find('img');
    }
    const link = linkElement.attr('href');
    let thumbnail = imageElement.data('src') ?? imageElement.attr('src');
    if (config.ehentai.img_proxy && thumbnail) {
        const url = new URL(thumbnail);
        thumbnail = config.ehentai.img_proxy + url.pathname + url.search;
    }
    let description = `<img src='${thumbnail}' alt='thumbnail'>`;
    let myTagsHtml = '';
    if (includeMyTags) {
        const tagsSelector = myTagsSelectors[layout];
        if (tagsSelector) {
            const highlightedTags = el.find(`${tagsSelector}[style]`);
            if (highlightedTags.length > 0) {
                myTagsHtml = '<p>';
                highlightedTags.each((_, tag) => {
                    myTagsHtml += `<code>${$(tag).text()}</code>&nbsp;&nbsp;`;
                });
                myTagsHtml += '</p>';
                description += myTagsHtml;
            }
        }
    }
    if (!title || !link) {
        return;
    }

    const item: DataItem & { bittorrentPageUrl?: string; thumbnail?: string; myTagsHtml?: string } = {
        thumbnail,
        title,
        description,
        myTagsHtml,
        pubDate,
        link,
    };
    if (includeBittorrent) {
        const downloadElement = el.find('div.gldown');
        const bittorrentPageUrl = downloadElement.find('a').attr('href');
        if (bittorrentPageUrl && isGalleryUrl(bittorrentPageUrl)) {
            item.bittorrentPageUrl = bittorrentPageUrl;
        }
    }
    if ('le'.includes(layout)) {
        // artist tags will only show in Compact or Extended layout
        // get artist names as author
        item.author = $(el)
            .find('div.gt[title^="artist:"]')
            .toArray()
            .map((tag) => $(tag).text())
            .join(' / ');
    }
    return item;
}

async function parsePage(cache, data, includeBittorrent: string | boolean, embedThumbnail: string | boolean, torrentState: TorrentState, includeMyTags: string | boolean = false) {
    const $ = load(data);
    // "m" for Minimal
    // "p" for Minimal+
    // "l" for Compact
    // "e" for Extended
    // "t" for Thumbnail
    let layout = 't';

    // "itg gld" for Thumbnail
    let galleries = $('div[class^="itg gld"]');
    // "itg gltm" for Minimal or Minimal+
    if (galleries.length <= 0) {
        galleries = $('table[class^="itg gltm"] tbody');
        layout = 'm';
    }
    // "itg gltc" for Compact
    if (galleries.length <= 0) {
        galleries = $('table[class^="itg gltc"] tbody');
        layout = 'l';
    }
    // "itg glte" for Extended
    if (galleries.length <= 0) {
        galleries = $('table[class^="itg glte"] tbody');
        layout = 'e';
    }
    if (galleries.length <= 0) {
        return [];
    }

    const items = galleries
        .children()
        .toArray()
        .map((element) => parseElement($, element, layout, includeBittorrent, includeMyTags))
        .filter((item) => item !== undefined);
    return await pMap(
        items,
        async (item) => {
            if (embedThumbnail && item.thumbnail) {
                const thumbnail = await getThumbnail(cache, item.thumbnail);
                item.description = `<img src='${thumbnail}' alt='thumbnail'>${item.myTagsHtml ?? ''}`;
            }
            if (includeBittorrent && item.bittorrentPageUrl) {
                const bittorrentUrl = await getBittorrent(cache, item.bittorrentPageUrl, torrentState);
                if (bittorrentUrl) {
                    item.enclosure_url = bittorrentUrl;
                    item.enclosure_type = 'application/x-bittorrent';
                }
            }
            return item;
        },
        { concurrency: 3 }
    );
}

function getBittorrent(cache, bittorrentPageUrl, torrentState: TorrentState) {
    return cache.tryGet(bittorrentPageUrl, async () => {
        try {
            const response = await got({ method: 'get', url: bittorrentPageUrl, headers });
            const $ = load(response.data);
            const forms = $('form').toArray();
            let bittorrentUrl;
            for (const formElement of forms) {
                const linkElement = $(formElement).find('a');
                const onclick = linkElement.attr('onclick');
                if (!onclick) {
                    continue;
                }
                const match = onclick.match(/'(.*?)'/);
                if (!match) {
                    continue;
                }
                bittorrentUrl = match[1];
                const tokenMatch = bittorrentUrl.match(/torrent\?p=(.*)$/);
                if (tokenMatch) {
                    torrentState.token = tokenMatch[1];
                }
            }
            return bittorrentUrl;
        } catch {
            return;
        }
    });
}

async function updateBittorrentUrl(cache, items, torrentState: TorrentState) {
    // Refresh cached torrent passwords only when this request obtained a new one.
    if (torrentState.token) {
        await Promise.all(
            items.map((item) => {
                if (!item.enclosure_url) {
                    return;
                }
                item.enclosure_url = item.enclosure_url.replace(/torrent\?p=.*$/, () => `torrent?p=${torrentState.token}`);
                return cache.set(item.bittorrentPageUrl, item.enclosure_url);
            })
        );
    }
    return items;
}

async function gatherItemsByPage(cache, url, includeBittorrent: string | boolean, embedThumbnail: string | boolean, includeMyTags: string | boolean = false) {
    const response = await ehgot(url);
    const torrentState: TorrentState = {};
    const items = await parsePage(cache, response.data, includeBittorrent, embedThumbnail, torrentState, includeMyTags);
    return (await updateBittorrentUrl(cache, items, torrentState)).map((item) => {
        delete item.thumbnail;
        delete item.bittorrentPageUrl;
        delete item.myTagsHtml;
        return item;
    });
}

function checkFirstPage(page?: string) {
    if (page !== undefined && page !== '0') {
        throw new InvalidParameterError('Only the latest first page is supported. Omit the page parameter or use 0.');
    }
}

function getFavoritesItems(cache, favcat, inlineSet, page, getBittorrent: string | boolean = false, embedThumb: string | boolean = false, includeMyTags: string | boolean = false) {
    checkFirstPage(page);
    return gatherItemsByPage(cache, `favorites.php?favcat=${favcat}&inline_set=${inlineSet}`, getBittorrent, embedThumb, includeMyTags);
}

function getSearchItems(cache, params = '', page, getBittorrent: string | boolean = false, embedThumb: string | boolean = false, includeMyTags: string | boolean = false) {
    checkFirstPage(page);
    const query = new URLSearchParams(params);
    for (const key of ['next', 'prev', 'page']) {
        query.delete(key);
    }
    return gatherItemsByPage(cache, `?${query}`, getBittorrent, embedThumb, includeMyTags);
}

function getTagItems(cache, tag, page, getBittorrent: string | boolean = false, embedThumb: string | boolean = false, includeMyTags: string | boolean = false) {
    checkFirstPage(page);
    return gatherItemsByPage(cache, `tag/${encodeURIComponent(tag)}`, getBittorrent, embedThumb, includeMyTags);
}

function getWatchedItems(cache, params = '', getBittorrent: string | boolean = false, embedThumb: string | boolean = false, includeMyTags: string | boolean = false) {
    return gatherItemsByPage(cache, `watched?${params}`, getBittorrent, embedThumb, includeMyTags);
}

function getPopularItems(cache, params = '', getBittorrent: string | boolean = false, embedThumb: string | boolean = false, includeMyTags: string | boolean = false) {
    return gatherItemsByPage(cache, `popular?${params}`, getBittorrent, embedThumb, includeMyTags);
}

async function getToplistItems(cache, tl, page, getBittorrent: string | boolean = false, embedThumb: string | boolean = false, includeMyTags: string | boolean = false) {
    return gatherItemsByPage(cache, `toplist.php?tl=${tl}${page !== undefined ? `&p=${page}` : ''}`, getBittorrent, embedThumb, includeMyTags);
}

export default { getFavoritesItems, getSearchItems, getTagItems, getWatchedItems, getPopularItems, getToplistItems, hasCookie, fromEx };
