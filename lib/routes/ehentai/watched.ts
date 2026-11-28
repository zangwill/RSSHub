import type { Route } from '@/types';
import ConfigNotFoundError from '@/errors/types/config-not-found';
import cache from '@/utils/cache';
import { queryToBoolean } from '@/utils/readable-social';

import EhAPI from './ehapi';

export const route: Route = {
    path: '/watched/:params?/:routeParams?',
    categories: ['picture'],
    example: '/ehentai/watched/f_cats=1021/bittorrent=true&embed_thumb=false&my_tags=true',
    parameters: {
        params: 'Search parameters. You can copy the content after `https://e-hentai.org/watched?`',
        routeParams: 'Additional parameters, see the table above',
    },
    features: {
        requireConfig: [
            { name: 'EH_IPB_MEMBER_ID', description: 'E-Hentai member ID for the watched account' },
            { name: 'EH_IPB_PASS_HASH', description: 'E-Hentai account session password hash' },
            { name: 'EH_SK', description: 'E-Hentai account session key' },
        ],
        requirePuppeteer: false,
        antiCrawler: true,
        supportBT: true,
        supportPodcast: false,
        supportScihub: false,
        nsfw: true,
    },
    name: 'Watched',
    maintainers: ['yindaheng98', 'syrinka', 'rosystain'],
    handler,
};

async function handler(ctx) {
    if (!EhAPI.hasCookie) {
        throw new ConfigNotFoundError('E-Hentai watched require EH_IPB_MEMBER_ID, EH_IPB_PASS_HASH, and EH_SK. Configure the watched account before using this route.');
    }

    let params = ctx.req.param('params');
    let routeParams = ctx.req.param('routeParams');

    if (params && !routeParams && (params.includes('bittorrent=') || params.includes('embed_thumb=') || params.includes('my_tags='))) {
        routeParams = params;
        params = '';
    }

    const routeParamsParsed = new URLSearchParams(routeParams);
    const bittorrent = queryToBoolean(routeParamsParsed.get('bittorrent')) ?? false;
    const embedThumb = queryToBoolean(routeParamsParsed.get('embed_thumb')) ?? false;
    const myTags = queryToBoolean(routeParamsParsed.get('my_tags')) ?? false;

    const items = await EhAPI.getWatchedItems(cache, params, bittorrent, embedThumb, myTags);

    let title = params;
    const match = /f_search=([^&]+)/.exec(title);
    title = match?.[1] ? decodeURIComponent(match[1]) : 'Watched';

    return EhAPI.fromEx
        ? {
              title: `${title} - ExHentai Watched`,
              link: `https://exhentai.org/watched?${params || ''}`,
              item: items,
          }
        : {
              title: `${title} - E-Hentai Watched`,
              link: `https://e-hentai.org/watched?${params || ''}`,
              item: items,
          };
}
