import { after, before, test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { buildV2Database } from '../../database/scripts/build-v2.mjs'
import { createServer } from '../src/server.mjs'

const sourcePath = fileURLToPath(new URL('../../database/source/sheet-data.json', import.meta.url))
const frontendDir = fileURLToPath(new URL('../../frontend', import.meta.url))

let server
let baseUrl
let tmpDir
const mapResolverCalls = []

before(async () => {
  tmpDir = mkdtempSync(join(tmpdir(), 'szms-api-'))
  const dbPath = join(tmpDir, 'test.sqlite')
  buildV2Database({ sourcePath, dbPath })
  server = createServer({
    dbPath,
    frontendDir,
    mapResolver: async (item) => {
      mapResolverCalls.push(item.id)
      if (item.name.includes('麓叔三不炒')) return null
      return { uid: 'test-ui', x: 12667405.14, y: 2577986.15 }
    },
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  baseUrl = `http://127.0.0.1:${server.address().port}`
})

after(async () => {
  if (server) {
    server.closeAllConnections?.()
    await new Promise((resolve) => server.close(resolve))
  }
  if (tmpDir) rmSync(tmpDir, { recursive: true, force: true })
})

async function get(path) {
  const response = await fetch(`${baseUrl}${path}`)
  const contentType = response.headers.get('content-type') ?? ''
  const body = contentType.includes('application/json') ? await response.json() : await response.text()
  return { response, body, contentType }
}

test('health and meta describe the v2 content snapshot', async () => {
  const health = await get('/api/health')
  assert.equal(health.response.status, 200)
  assert.equal(health.body.ok, true)

  const { response, body } = await get('/api/meta')
  assert.equal(response.status, 200)
  assert.equal(body.totals.items, 262)
  assert.equal(body.totals.recommendations, 276)
  assert.equal(body.totals.shops, 286)
  assert.equal(body.totals.blackOnlyShops, 24)
  assert.equal(body.totals.warnings, 27)
  assert.equal(body.totals.warningGroups, 26)
  assert.equal(body.totals.tips, 7)
  assert.equal(body.site.title, '深圳焚诀')
  assert.equal(body.source.title, '深圳焚诀')
  assert.equal(body.source.tabs.length, 20)

  const categories = Object.fromEntries(body.categories.map((row) => [row.key, row.count]))
  assert.deepEqual(categories, { food: 219, drink: 17, snack: 24, entertainment: 2 })

  const districts = Object.fromEntries(body.districts.map((row) => [row.name, row.count]))
  assert.equal(districts['福田区'], 35)
  assert.equal(districts['宝安区'], 45)
  assert.equal(districts['深圳市外'], 15)
  assert.equal(districts['深汕合作区'], 0)
  assert.equal(body.districts.length, 12)
})

test('items are canonical shops and brand-level grouping keeps recommendations', async () => {
  const all = await get('/api/items')
  assert.equal(all.response.status, 200)
  assert.equal(all.body.total, 262)
  assert.equal(all.body.items.length, 24)
  assert.equal(all.body.page, 1)
  assert.ok(all.body.totalPages >= 11)

  const byName = await get('/api/items?q=' + encodeURIComponent('潮汕'))
  assert.ok(byName.body.items.some((item) => item.name === '潮汕食代168'))

  const byDish = await get('/api/items?q=' + encodeURIComponent('牛腩饭'))
  assert.ok(byDish.body.items.some((item) => item.name === '潮汕食代168'))

  const futian = await get('/api/items?district=' + encodeURIComponent('福田区') + '&category=food')
  assert.equal(futian.body.total, 35)
  assert.ok(futian.body.items.every((item) => item.district === '福田区'))

  const drinks = await get('/api/items?category=drink')
  assert.equal(drinks.body.total, 17)
  assert.ok(drinks.body.items.every((item) => item.category === 'drink'))

  const snackAndDistrict = await get('/api/items?category=snack&district=' + encodeURIComponent('福田区'))
  assert.equal(snackAndDistrict.body.total, 0)

  // Six source recommendation rows for 一点点/1点点 become one brand-level shop.
  const oneDot = await get('/api/items?q=' + encodeURIComponent('一点点'))
  const oneDotShop = oneDot.body.items.find((item) => item.name === '一点点')
  assert.ok(oneDotShop)
  assert.equal(oneDotShop.id, 'sheet-shop-3588463639c71d02')
  assert.equal(oneDotShop.recommendationCount, 6)
  assert.equal(oneDotShop.scope, 'brand')
  const aliasSearch = await get('/api/items?q=' + encodeURIComponent('1点点'))
  assert.ok(aliasSearch.body.items.some((item) => item.name === '一点点'))
  const mergedLink = await get('/api/items/sheet-shop-a70a4ec6de5f253d')
  assert.equal(mergedLink.response.status, 200)
  assert.equal(mergedLink.body.item.name, '一点点')
  assert.equal(mergedLink.body.recommendations.length, 6)

  const lucky = await get('/api/items?q=' + encodeURIComponent('瑞幸咖啡'))
  const luckyShop = lucky.body.items.find((item) => item.name === '瑞幸咖啡')
  assert.ok(luckyShop)
  assert.equal(luckyShop.id, 'sheet-shop-9af942885200498d')
  assert.equal(luckyShop.recommendationCount, 5)
  const luckyAlias = await get('/api/items?q=' + encodeURIComponent('瑞星咖啡'))
  assert.ok(luckyAlias.body.items.some((item) => item.name === '瑞幸咖啡'))
  const luckyOldLink = await get('/api/items/sheet-shop-08b924a32b153610')
  assert.equal(luckyOldLink.response.status, 200)
  assert.equal(luckyOldLink.body.item.name, '瑞幸咖啡')
  assert.equal(luckyOldLink.body.recommendations.length, 5)
})

test('random pick respects filters and avoids repeating the previous shop', async () => {
  const any = await get('/api/random')
  assert.equal(any.response.status, 200)
  assert.ok(any.body.item)
  assert.ok(any.body.item.id)
  assert.ok(any.body.item.recommendationCount > 0)

  const drink = await get('/api/random?category=drink')
  assert.equal(drink.response.status, 200)
  assert.equal(drink.body.item.category, 'drink')
  assert.equal(drink.body.item.district, null)

  const anotherDrink = await get('/api/random?category=drink&exclude=' + encodeURIComponent(drink.body.item.id))
  assert.ok(anotherDrink.body.item)
  assert.notEqual(anotherDrink.body.item.id, drink.body.item.id)

  const nanshan = await get('/api/random?category=food&district=' + encodeURIComponent('南山区'))
  assert.equal(nanshan.body.item.category, 'food')
  assert.equal(nanshan.body.item.district, '南山区')

  const empty = await get('/api/random?category=drink&district=' + encodeURIComponent('南山区'))
  assert.equal(empty.response.status, 200)
  assert.equal(empty.body.item, null)

  // There is only one source shop in 盐田区; excluding it must not dead-end.
  const only = await get('/api/random?category=food&district=' + encodeURIComponent('盐田区'))
  assert.ok(only.body.item)
  const fallback = await get('/api/random?category=food&district=' + encodeURIComponent('盐田区') + '&exclude=' + encodeURIComponent(only.body.item.id))
  assert.equal(fallback.body.item.id, only.body.item.id)
})

test('items sort by merged likes/praise and paginate without repeating rows', async () => {
  const liked = await get('/api/items?sort=likes&pageSize=5')
  assert.equal(liked.body.items[0].name, '麓叔三不炒')
  assert.equal(liked.body.items[0].likes, 4)

  const praised = await get('/api/items?sort=praise&pageSize=5')
  assert.equal(praised.body.items[0].name, '麓叔三不炒')

  const page1 = await get('/api/items?pageSize=10&page=1')
  const page2 = await get('/api/items?pageSize=10&page=2')
  assert.equal(page2.body.page, 2)
  assert.equal(page2.body.items.length, 10)
  assert.equal(page2.body.total, 262)
  assert.notDeepEqual(page1.body.items.map((item) => item.id), page2.body.items.map((item) => item.id))
})

test('map redirect resolves the first Baidu result and falls back to the city center', async () => {
  const { parseBaiduMobileSearch } = await import('../src/baidu-map.mjs')
  const parsed = parseBaiduMobileSearch('<a data-uid="abc123" data-poiname="测试店"></a><script>{"uid":"abc123","x":1266740514,"y":257798615}</script>')
  assert.deepEqual(parsed, { uid: 'abc123', name: '测试店', x: 12667405.14, y: 2577986.15 })

  const shop = (await get('/api/items?q=' + encodeURIComponent('潮汕食代168'))).body.items[0]
  const response = await fetch(`${baseUrl}/go/map/${encodeURIComponent(shop.id)}`, { redirect: 'manual' })
  assert.equal(response.status, 302)
  const target = new URL(response.headers.get('location'))
  assert.equal(target.origin, 'https://map.baidu.com')
  assert.equal(target.searchParams.get('l'), '17')
  assert.equal(target.searchParams.get('c'), '12667405.14,2577986.15')
  assert.ok(target.searchParams.get('s').includes('潮汕食代168'))
  assert.equal(mapResolverCalls.at(-1), shop.id)

  const fallbackShop = (await get('/api/items?q=' + encodeURIComponent('麓叔三不炒'))).body.items[0]
  const fallback = await fetch(`${baseUrl}/go/map/${encodeURIComponent(fallbackShop.id)}`, { redirect: 'manual' })
  const fallbackTarget = new URL(fallback.headers.get('location'))
  assert.equal(fallbackTarget.searchParams.get('l'), '15')
  assert.equal(fallbackTarget.searchParams.get('c'), '12697005.691847,2560328.6694923')

  const explicit = (await get('/api/items?q=' + encodeURIComponent('梦见烧烤'))).body.items[0]
  const explicitResponse = await fetch(`${baseUrl}/go/map/${encodeURIComponent(explicit.id)}`, { redirect: 'manual' })
  assert.equal(explicitResponse.headers.get('location'), 'https://j.map.baidu.com/1e/up0M')
})

test('item detail carries the shop, recommendation rows and reports', async () => {
  const detail = await get('/api/items/xucXdV-2')
  assert.equal(detail.response.status, 200)
  assert.equal(detail.body.item.name, '潮汕食代168')
  assert.equal(detail.body.item.address, '福保地铁站附近')
  assert.deepEqual(detail.body.warnings, [])
  assert.deepEqual(detail.body.sourceReviews, [])
  assert.equal(detail.body.recommendations.length, 1)
  assert.equal(detail.body.recommendations[0].recommender, 'E')
  assert.equal(detail.body.recommendations[0].myVote, 0)

  // The old recommendation id still resolves to the canonical shop.
  const byRecId = await get('/api/items/' + encodeURIComponent(detail.body.item.id))
  assert.equal(byRecId.response.status, 200)
  assert.equal(byRecId.body.item.name, '潮汕食代168')

  const warned = await get('/api/items?q=' + encodeURIComponent('舟市海鲜自助'))
  assert.equal(warned.body.total, 0)

  const missing = await get('/api/items/does-not-exist')
  assert.equal(missing.response.status, 404)
  assert.equal(typeof missing.body.error.message, 'string')
})

test('warnings keep all reports and group by canonical shop or broad target', async () => {
  const warnings = await get('/api/warnings')
  assert.equal(warnings.response.status, 200)
  assert.equal(warnings.body.totalReports, 27)
  assert.equal(warnings.body.totalGroups, 26)

  const matched = await get('/api/warnings?q=' + encodeURIComponent('阿文'))
  assert.equal(matched.body.totalGroups, 1)
  assert.equal(matched.body.groups[0].reportCount, 2)

  const broad = warnings.body.groups.filter((group) => group.targetKind === 'brand' || group.targetKind === 'area')
  assert.equal(broad.length, 2)
  assert.deepEqual(new Set(broad.map((group) => group.name)), new Set(['深圳所有歌志轩拉面', '地铁站所有的新疆烧烤']))

  // Blacklist-only shops do not leak into normal discovery or suggestions.
  const normalShopSearch = await get('/api/items?q=' + encodeURIComponent('阿文'))
  assert.equal(normalShopSearch.body.total, 0)
  const normalSuggest = await get('/api/suggest?q=' + encodeURIComponent('阿文'))
  assert.deepEqual(normalSuggest.body.suggestions, [])

  const tips = await get('/api/tips')
  assert.equal(tips.response.status, 200)
  assert.equal(tips.body.total, 7)
  assert.ok(tips.body.tips.some((tip) => tip.name === '闲鱼'))
  assert.ok(tips.body.tips.some((tip) => tip.name === '美团外卖宝藏券'))
  assert.ok(!tips.body.tips.some((tip) => tip.name === 'x'))
})

test('multi-recommendation shops expose every recommendation and search matches the right one', async () => {
  const byDish = await get('/api/items?q=' + encodeURIComponent('葡萄冰萃美式'))
  const shop = byDish.body.items.find((item) => item.name === '瑞幸咖啡')
  assert.ok(shop)
  assert.equal(shop.recommendationCount, 5)
  assert.equal(shop.recommendations.length, 5)
  const grape = shop.recommendations.find((row) => row.item === '葡萄冰萃美式')
  assert.ok(grape)
  assert.deepEqual(shop.matchedRecommendationIds, [grape.id])
  const latte = shop.recommendations.find((row) => row.item === '茉莉花香拿铁')
  assert.equal(latte.criticism, 3)
  assert.equal(latte.praise, 1)

  // Searching a term shared by two recommendations marks both, not only the first.
  const americano = await get('/api/items?q=' + encodeURIComponent('美式'))
  const coffee = americano.body.items.find((item) => item.name === '瑞幸咖啡')
  assert.ok(coffee)
  assert.deepEqual(
    coffee.recommendations.filter((row) => coffee.matchedRecommendationIds.includes(row.id)).map((row) => row.item).sort(),
    ['小黄油美式', '葡萄冰萃美式'],
  )

  // A shop-name search still falls back to one primary suggestion per shop.
  const byShop = await get('/api/suggest?q=' + encodeURIComponent('瑞幸') + '&limit=6')
  assert.equal(byShop.body.suggestions.filter((row) => row.name === '瑞幸咖啡').length, 1)

  // A dish-name search suggests the matched recommendation, not the primary one.
  const byRec = await get('/api/suggest?q=' + encodeURIComponent('葡萄') + '&limit=6')
  const hit = byRec.body.suggestions.find((row) => row.name === '瑞幸咖啡')
  assert.ok(hit)
  assert.equal(hit.item, '葡萄冰萃美式')
  assert.equal(hit.recommendationId, grape.id)
  assert.match(hit.label, /瑞幸咖啡 · 葡萄冰萃美式/)

  // Multi-term suggestions use the same AND rule as search.
  const byTerms = await get('/api/suggest?q=' + encodeURIComponent('瑞幸 葡萄') + '&limit=6')
  assert.ok(byTerms.body.suggestions.some((row) => row.name === '瑞幸咖啡' && row.recommendationId === grape.id))

  // Food shops keep the dish name in recommendations (item is empty there).
  const foodSuggestion = await get('/api/suggest?q=' + encodeURIComponent('牛腩饭') + '&limit=6')
  assert.ok(foodSuggestion.body.suggestions.some((row) => row.name === '潮汕食代168' && /牛腩饭/.test(row.label)))
})

test('suggestions and stats are built from the same normalized shop data', async () => {
  const suggestions = await get('/api/suggest?q=' + encodeURIComponent('潮汕') + '&limit=6')
  assert.equal(suggestions.response.status, 200)
  assert.ok(suggestions.body.suggestions.length <= 6)
  assert.ok(suggestions.body.suggestions.some((row) => row.name === '潮汕食代168'))

  const empty = await get('/api/suggest?q=')
  assert.deepEqual(empty.body.suggestions, [])

  const stats = await get('/api/stats')
  assert.equal(stats.response.status, 200)
  assert.equal(stats.body.totals.places, 262)
  assert.equal(stats.body.totals.recommendations, 276)
  assert.equal(stats.body.totals.contributors, 82)
  assert.equal(stats.body.totals.likes, 15)
  assert.equal(stats.body.totals.sourceLikes, 15)
  assert.equal(stats.body.totals.siteLikes, 0)
  assert.equal(stats.body.totals.siteDislikes, 0)
  assert.equal(stats.body.totals.warnings, 27)
  assert.equal(stats.body.totals.food, 219)
  assert.equal(stats.body.totals.drink, 17)
  assert.equal(stats.body.topContributors[0].name, '苏幕遮')
  assert.equal(stats.body.topContributors[0].count, 31)
  assert.equal(stats.body.topLiked[0].name, '麓叔三不炒')
  assert.equal(stats.body.topLiked[0].likes, 4)
  assert.equal(stats.body.quality.missingAddress, 6)
  assert.equal(stats.body.quality.missingDishOrItem, 12)
  assert.equal(stats.body.quality.missingRecommender, 12)
  assert.equal(stats.body.quality.unnamedPlaces, 1)
  assert.equal(stats.body.quality.duplicateWarningReports, 1)
  assert.equal(stats.body.about.qualityIssues.length, 6)
  assert.equal(stats.body.about.nextSteps.length, 4)
  assert.equal(stats.body.about.contentProfile.length, 6)
})

test('serves the SPA shell and lets client routes fall through', async () => {
  const home = await get('/')
  assert.equal(home.response.status, 200)
  assert.match(home.contentType, /text\/html/)
  assert.match(home.body, /深圳焚诀/)

  const route = await get('/explore?q=' + encodeURIComponent('潮汕'))
  assert.equal(route.response.status, 200)
  assert.match(route.contentType, /text\/html/)

  const detailRoute = await get('/place/xucXdV-2')
  assert.equal(detailRoute.response.status, 200)
  assert.match(detailRoute.contentType, /text\/html/)

  const missingApi = await get('/api/not-a-route')
  assert.equal(missingApi.response.status, 404)
  assert.equal(missingApi.contentType.includes('application/json'), true)

  const missingAsset = await get('/src/does-not-exist.js')
  assert.equal(missingAsset.response.status, 404)

  const asset = await fetch(`${baseUrl}/src/main.js`)
  const etag = asset.headers.get('etag')
  assert.ok(etag, 'static assets have an ETag')
  const revalidated = await fetch(`${baseUrl}/src/main.js`, { headers: { 'If-None-Match': etag } })
  assert.equal(revalidated.status, 304)
  assert.equal((await revalidated.arrayBuffer()).byteLength, 0)
})
