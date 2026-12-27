const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const vm = require('node:vm')
const path = require('node:path')
const script = fs.readFileSync(path.join(__dirname, '..', 'UltraBoxy.js'), 'utf8')
const delay = ms => new Promise(resolve => setTimeout(resolve, ms))
const normal = value => JSON.parse(JSON.stringify(value))

function fixture(settings = {}, behavior = {}, code = script) {
  const requests = [], logs = []
  let activePages = 0, peakPages = 0
  const files = [
    {fid: 1, file_name: 'Example.2025.1080p.x264.mkv', file_size_bytes: 1073741824, duration: 1800},
    {fid: 2, file_name: 'Example.2025.720p.mp4', duration: 1800},
    {fid: 3, file_name: 'Example.2025.2160p.HEVC.mkv', duration: 1800},
    {fid: 4, file_name: 'Example.2025.480p.mp4', duration: 1800}
  ]
  const context = {
    module: { exports: {} }, Map, Set, URL, AbortController, setTimeout, clearTimeout,
    SCRAPER_SETTINGS: { febcloud_ui:'test-value', ...settings },
    console: {log: x=>logs.push(x), warn: x=>logs.push(x), error: x=>logs.push(x)},
    fetch: async (address, opts) => {
      const url = new URL(address)
      requests.push({url, headers:opts.headers || {}})
      const response = (data, status=200) => ({ok:status===200, status, redirected:false, url:address, json:async()=>normal(data), text:async()=>String(data)})
      if (url.hostname.endsWith('.hf.space')) {if (behavior.mappingDelay) await delay(behavior.mappingDelay);return response({mid:10,title:'Example',year:2025})}
      if (url.pathname.endsWith('/to_share_page')) {if (behavior.shareDelay) await delay(behavior.shareDelay);return response({data:{share_link:'/share/mock'}})}
      if (url.pathname.endsWith('/file_share_list')) {
        activePages++
        peakPages=Math.max(peakPages,activePages)
        await delay(behavior.pageDelay || 15)
        activePages--
        const page=Number(url.searchParams.get('page'))
        if (behavior.failedPage===page) return response({},404)
        if (behavior.tv) {
          return response({data:{file_list:url.searchParams.has('parent_id')?
            [{fid:1,file_name:'Episode 1.mp4'},{fid:2,file_name:'E02.mp4'}]:
            [{fid:99,file_name:'Season 01',is_dir:1}],total_pages:1}})
        }
        const file={...files[page-1]}
        if(behavior.embedded) file.sources=[{url:'https://media.example.test/embedded-'+page+'.mp4'}]
        return response({data:{file_list:files[page-1]?[file]:[],total_pages:4,total:4}})
      }
      if (url.pathname.endsWith('/video_quality_list')) {
        const fid=url.searchParams.get('fid')
        if(behavior.qualityDelay) await delay(behavior.qualityDelay)
        return response({
          html:'<a data-quality="original" DATA-CODEC="HEVC" data-url="https://media.example.test/'+fid+'.mkv" data-duration="1800"><span class="size">1 GB</span></a>',
          sources:[{url:'https://media.example.test/'+fid+'-720.mp4',height:720,video_codec:'h264'}],
          hls:[{url:'https://media.example.test/master.m3u8'}]
        })
      }
      if(url.pathname==='/master.m3u8') {if (behavior.hlsDelay) await delay(behavior.hlsDelay);return response('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1400000,RESOLUTION=1280x720,CODECS="avc1.4d401f,mp4a.40.2"\n720.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=3000000,RESOLUTION=1920x1080\n1080.m3u8')}
      throw new Error('unexpected fixture URL')
    }
  }
  vm.runInNewContext(code,context)
  return {api:context.module.exports, requests, logs, peak:()=>peakPages, settings:context.SCRAPER_SETTINGS}
}

const count = (f, fragment) => f.requests.filter(r=>r.url.pathname.includes(fragment)).length
const sorted = rows => normal(rows).sort((a,b)=>a.url.localeCompare(b.url))

test('all direct, original and HLS variant links are preserved; duplicate HLS is fetched once', async () => {
  const f=fixture()
  const rows=await f.api.getStreams('1','movie')
  assert.equal(rows.length,11)
  assert.equal(count(f,'master.m3u8'),1)
  assert.equal(count(f,'file_share_list'),4)
  assert.ok(f.peak()>1)
  assert.ok(rows.some(r=>r.url.endsWith('/1080.m3u8') && r.resolution==='1080p'))
  assert.ok(rows.some(r=>r.url.endsWith('/1.mkv') && r.title.includes('1 GB') && r.title.includes('H.265')))
  assert.ok(rows.every(r=>r.name==='' && r.quality===r.title))
  assert.ok(f.logs.some(x=>String(x).includes('UltraBoxy performance')))
  assert.ok(!JSON.stringify(f.logs).includes('test-value'))
})

test('warm lookup reuses safe metadata but refreshes every quality URL', async () => {
  const f=fixture()
  const a=await f.api.getStreams('1','movie')
  const n=f.requests.length
  const b=await f.api.getStreams('1','movie')
  assert.deepEqual(sorted(a),sorted(b))
  assert.equal(f.requests.length-n,5)
  assert.equal(count(f,'file_share_list'),4)
  assert.equal(count(f,'video_quality_list'),8)
})

test('simultaneous identical lookups coalesce, produce independent results', async () => {
  const f=fixture()
  const [a,b]=await Promise.all([f.api.getStreams('1','movie'),f.api.getStreams('1','movie')])
  assert.deepEqual(sorted(a),sorted(b))
  assert.equal(count(f,'video_quality_list'),4)
  a[0].headers.Referer='changed'
  assert.notEqual(b[0].headers.Referer,'changed')
})

test('episode switching preserves episode matching and reuses folder listings', async () => {
  const f=fixture({}, {tv:true})
  const a=await f.api.getStreams('8','tv',1,1)
  const b=await f.api.getStreams('8','tv',1,2)
  assert.ok(a.every(r=>r.title.includes('S01E01')))
  assert.ok(b.every(r=>r.title.includes('S01E02')))
  assert.equal(count(f,'file_share_list'),2)
  assert.equal(count(f,'video_quality_list'),2)
  assert.ok(a.some(r=>r.url.endsWith('/1.mkv')))
  assert.ok(b.some(r=>r.url.endsWith('/2.mkv')))
})

test('listings carrying source URLs are never cached', async () => {
  const f=fixture({}, {embedded:true})
  const a=await f.api.getStreams('1','movie')
  assert.ok(a.some(r=>r.url.endsWith('embedded-1.mp4')))
  await f.api.getStreams('1','movie')
  assert.equal(count(f,'file_share_list'),8)
})

test('disable HLS expansion explicitly; credentials go only to provider quality API', async () => {
  const f=fixture({expand_hls:false})
  const rows=await f.api.getStreams('1','movie')
  assert.equal(rows.length,9)
  assert.equal(count(f,'master.m3u8'),0)
  assert.ok(rows.some(r=>r.url.endsWith('master.m3u8')))
  for (const request of f.requests) {
    if(request.url.pathname.endsWith('/video_quality_list')) assert.equal(request.headers.Cookie,'ui=test-value')
    else assert.equal(request.headers.Cookie,undefined)
  }
})

test('partial failed listings are not cached', async () => {
  const f=fixture({}, {failedPage:3})
  const first=await f.api.getStreams('1','movie')
  assert.ok(first.length>0)
  const before=count(f,'file_share_list')
  await f.api.getStreams('1','movie')
  assert.ok(count(f,'file_share_list')>before)
})

test('cache disabling and concurrency settings remain functional', async () => {
  const f=fixture({mapping_cache_ms:'0',share_cache_ms:'0',file_cache_ms:'0',pagination_concurrency:'1',quality_concurrency:'1'})
  const a=await f.api.getStreams('1','movie')
  const b=await f.api.getStreams('1','movie')
  assert.equal(f.peak(),1)
  assert.equal(count(f,'file_share_list'),8)
  assert.deepEqual(sorted(a),sorted(b))
})

// Optional local comparison against the user's original script (do not commit real credentials).
test('optional original parity and benchmark', {skip:!process.env.ULTRABOXY_BASELINE}, async () => {
  const baseline=fs.readFileSync(process.env.ULTRABOXY_BASELINE,'utf8')
  const behavior={mappingDelay:75,shareDelay:75,pageDelay:100,qualityDelay:150,hlsDelay:50}
  async function timed(f){
    const start=performance.now(), before=f.requests.length
    const rows=await f.api.getStreams('1','movie')
    return {rows,ms:Math.round(performance.now()-start),requests:f.requests.length-before}
  }
  const original=fixture({},behavior,baseline)
  const turbo=fixture({},behavior)
  const a=await timed(original), b=await timed(turbo), c=await timed(turbo)
  assert.deepEqual(sorted(a.rows),sorted(b.rows))
  assert.deepEqual(sorted(a.rows),sorted(c.rows))
  console.log('Mock benchmark:',JSON.stringify({
    original:{ms:a.ms,requests:a.requests,links:a.rows.length},
    optimizedCold:{ms:b.ms,requests:b.requests,links:b.rows.length},
    optimizedWarm:{ms:c.ms,requests:c.requests,links:c.rows.length}
  }))
})
