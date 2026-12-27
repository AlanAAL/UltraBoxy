var mapping = 'https://id-mapping-api-showbox-proxy.hf.space/api/media/'
var agent = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36'

// Enter private provider credentials through Nuvio settings.

function options(settings) {
  function number(key, fallback, min, max) {
    var raw=settings[key]
    if(raw===undefined || raw===null || String(raw).trim()==='') return fallback
    var value=Number(raw)
    return Number.isFinite(value) && value>=min && value<=max ? Math.floor(value) : fallback
  }

  return {
    deadline: number('deadline_ms',30000,1000,120000),
    initial: number('initial_timeout_ms',20000,100,120000),
    retry: number('retry_timeout_ms',4000,100,120000),
    hls: number('hls_timeout_ms',900,100,30000),
    mappingTTL: number('mapping_cache_ms',86400000,0,86400000),
    shareTTL: number('share_cache_ms',300000,0,3600000),
    listTTL: number('file_cache_ms',300000,0,3600000),
    parallelPages: number('pagination_concurrency',4,1,16),
    parallelFiles: number('quality_concurrency',0,0,64),
    parallelHls: number('hls_concurrency',0,0,64),
    expandHls: !/^(?:false|0|off)$/i.test(String(settings.expand_hls==null?'true':settings.expand_hls)),
    debug: !/^(?:false|0|off)$/i.test(String(settings.performance_logs==null?'true':settings.performance_logs))
  }
}

// Performance monitoring
function profile(config) {
  var start=Date.now(), stages={}, requests={}, cacheHits=0, dedupHits=0

  return {
    start:function(){return Date.now()},
    stage:function(name,t){
      stages[name]=(stages[name]||0)+Date.now()-t
    },
    request:function(name,t,ok){
      var row=requests[name] || (requests[name]={count:0,ms:0,failed:0})
      row.count++
      row.ms+=Date.now()-t
      if(!ok) row.failed++
    },
    hit:function(){cacheHits++},
    dedup:function(){dedupHits++},
    report:function(count){
      if(config.debug) console.log('UltraBoxy performance '+JSON.stringify({
        total_ms:Date.now()-start,
        links:count,
        stage_ms:stages,
        requests:requests,
        cache_hits:cacheHits,
        deduplicated:dedupHits
      }))
    }
  }
}

// Request concurrency
function limiter(max) {
  var active=0, queue=[]

  function pump(){
    while(queue.length && (!max || active<max)){
      active++
      var job=queue.shift()

      ;(function(j){
        Promise.resolve()
          .then(j.run)
          .then(j.resolve,j.reject)
          .then(function(){
            active--
            pump()
          })
      })(job)
    }
  }

  return function(run){
    return new Promise(function(resolve,reject){
      queue.push({run:run,resolve:resolve,reject:reject})
      pump()
    })
  }
}

// In-flight request deduplication
function memoize(inflight,key,run,stats) {
  if(inflight.has(key)){
    stats.dedup()
    return inflight.get(key)
  }

  var task=Promise.resolve().then(run)
  inflight.set(key,task)

  task.then(function(){
    if(inflight.get(key)===task) inflight.delete(key)
  },function(){
    if(inflight.get(key)===task) inflight.delete(key)
  })

  return task
}

// Optimized network requests
async function read(url,headers,deadline,validate,config,stats,label) {
  for(var attempt=0;attempt<2;attempt++){
    var start=Date.now()
    var remaining=deadline-start
    var timer
    var permanent=false
    var ok=false

    if(remaining<=0) throw new Error('Lookup deadline')

    var ctrl=typeof AbortController==='function'
      ? new AbortController()
      : null

    try {
      var opts={
        headers:headers || {},
        redirect:'error'
      }

      if(ctrl) opts.signal=ctrl.signal

      var request=fetch(url,opts).then(function(r){
        if(!r.ok || r.redirected){
          permanent=r.redirected ||
            (r.status>=400 && r.status<500 && r.status!==408)

          throw new Error('Rejected')
        }

        return r.json()
      })

      var data=typeof setTimeout==='function'
        ? await Promise.race([
            request,
            new Promise(function(_,reject){
              timer=setTimeout(function(){
                reject(new Error('timeout'))
                if(ctrl) ctrl.abort()
              },Math.min(
                remaining,
                attempt?config.retry:config.initial
              ))
            })
          ])
        : await request

      if(!data || (validate && !validate(data))){
        throw new Error('Empty response')
      }

      ok=true
      return data

    } catch(err) {
      if(config.debug){
        console.warn(
          'UltraBoxy: '+label+' failed after '+
          (Date.now()-start)+'ms'
        )
      }

      if(permanent || attempt || typeof setTimeout!=='function'){
        throw err
      }

      await new Promise(function(resolve){
        setTimeout(resolve,150)
      })

    } finally {
      if(typeof clearTimeout==='function') clearTimeout(timer)
      stats.request(label,start,ok)
    }
  }
}

// Stream extraction and single-pass HTML attribute parsing
function streamRows(data) {
  var rows = new Map()

  function merge(s) {
    if (!s || typeof s.url !== 'string') return

    var url = s.url.trim()
      .replace(/&amp;/g,'&')
      .replace(/^\/\//,'https://')

    if (!/^https:\/\/[a-z0-9.-]+(?::\d+)?\/[^\s]*$/i.test(url)) return

    if (/\/(?:login|share|watch|embed|page)(?:\/|$)|\.(html?|php|jpg|srt|vtt)$/i.test(url.split(/[?#]/)[0])) return

    var row = rows.get(url) || {url:url}

    Object.keys(s).forEach(function(k) {
      if(k!=='url' &&
        s[k]!=null &&
        s[k]!=='' &&
        typeof s[k]!=='object'
      ){
        row[k]=s[k]
      }
    })

    rows.set(url,row)
  }

  var html = [
    data.html,
    data.data && data.data.html
  ].filter(Boolean).join(' ')

  var chunks = html.split(
    /(?=<[a-z][^>]*\bdata-(?:url|hls|src)\s*=)/i
  )

  chunks.forEach(function(chunk) {
    var tag = chunk.split('>')[0]
    var attrs=Object.create(null)

    tag.replace(
      /\bdata-([\w-]+)\s*=\s*(["'])(.*?)\2/gi,
      function(_,key,quote,value){
        key=key.toLowerCase()

        if(!Object.prototype.hasOwnProperty.call(attrs,key)){
          attrs[key]=value
        }
      }
    )

    function attr(key){
      return attrs[key]
    }

    if(attr('hls')){
      merge({url:attr('hls'),format:'HLS'})
    }

    if (!attr('url') && !attr('src')) return

    var size = chunk.match(
      /class\s*=\s*["'][^"']*\bsize\b[^"']*["'][^>]*>([\s\S]*?)<\//i
    )

    var text = chunk
      .replace(/<[^>]*>/g,' ')
      .replace(/&nbsp;/gi,' ')

    var bytes = (
      size
        ? size[1].replace(/<[^>]*>/g,' ').replace(/&nbsp;/gi,' ')
        : text
    ).match(/\d+(?:[.,]\d+)?\s*[KMGT]i?B\b/i)

    var res = text.match(
      /\b(?:2160|1440|1080|720|576|480|360|240)p\b/i
    )

    merge({
      url:attr('url') || attr('src'),
      duration:attr('duration'),
      quality:attr('quality') || attr('label'),
      height:attr('height') || (res && res[0]),
      size:attr('size') || attr('file-size') || (bytes && bytes[0]),
      codec:attr('codec'),
      audio:attr('audio'),
      format:attr('format'),
      filename:attr('filename'),
      bitrate:attr('bitrate'),
      source:attr('source')
    })
  })

  ;[
    data.sources,
    data.data && data.data.sources,
    data.hls,
    data.data && data.data.hls,
    data.playlist,
    data.data && data.data.playlist
  ].forEach(function(list,index) {

    if (!list) return

    if (!Array.isArray(list)) {
      list=typeof list==="object" && !list.url && !list.file
        ? Object.keys(list).map(function(k){
            return typeof list[k]==="string"
              ? {url:list[k],quality:k}
              : list[k]
          })
        : [list]
    }

    if (!Array.isArray(list)) return

    list.forEach(function(s) {

      if (!s) return

      if (typeof s==='string') {
        return merge({
          url:s,
          format:index===2 || index===3?"HLS":""
        })
      }

      if(s.hls){
        merge({url:s.hls,format:"HLS"})
      }

      merge({
        url:s.url || s.file || s.src || s.play_url || s.stream_url,
        quality:s.quality || s.label,
        height:s.height || s.resolution,
        filename:s.file_name || s.filename,
        size:s.file_size_bytes || s.size_bytes || s.filesize || s.size || s.file_size,
        codec:s.video_codec || s.codec,
        audio:s.audio_codec || s.audio,
        source:s.release_source || s.source,
        duration:s.duration_seconds || s.duration,
        format:index===2 || index===3?"HLS":s.container || s.format || s.type,
        bitrate:s.bitrate_bps || s.bitrate || s.bandwidth || (s.bitrate_kbps*1000)
      })
    })
  })

  html.replace(
    /(?:file|src|hls)\s*[:=]\s*["'](https:\/\/[^"']+\.m3u8(?:\?[^"']*)?)["']/gi,
    function(_,url){
      merge({url:url,format:'HLS'})
    }
  )

  return Array.from(rows.values())
}

function renditionSize(value) {
  var text = String(value || '').trim()
  var label = text.match(/^(\d+(?:[.,]\d+)?)\s*([KMGT]i?B)$/i)

  if(label){
    return label[1].replace(',','.')+' '+label[2].toUpperCase()
  }

  if(!/^\d+$/.test(text) || +text<=0) return ''

  var n=+text, unit=0

  while(n>=1024 && unit<4){
    n/=1024
    unit++
  }

  return n.toFixed(unit?2:0)+' '+['B','KB','MB','GB','TB'][unit]
}

function playlistUrl(line,base) {
  if(typeof URL==='function') return new URL(line,base).href
  if(/^https:\/\//i.test(line)) return line
  if(/^\/\//.test(line)) return 'https:'+line
  if(/^[a-z]+:/i.test(line)) return ''

  var root=base.match(/^https:\/\/[^/]+/i)[0]
  var path=base.slice(root.length).split(/[?#]/)[0]

  if(line[0]==='?') return root+path+line

  var full=line[0]==='/'
    ? line
    : path.slice(0,path.lastIndexOf('/')+1)+line

  var parts=[]
  var bare=full.split(/[?#]/)[0]

  bare.split('/').forEach(function(p){
    if(p==='..') parts.pop()
    else if(p && p!=='.') parts.push(p)
  })

  return root+'/'+parts.join('/')+full.slice(bare.length)
}

function isHls(s) {
  return /\.m3u8(?:[?#]|$)/i.test(s.url) ||
    /hls|mpegurl|m3u8/i.test(s.format || s.quality || '')
}

// Full HLS variant extraction
async function variants(s,headers,config,stats) {
  if(!isHls(s)) return []

  var started=Date.now()
  var ok=false
  var timer
  var ctrl=typeof AbortController==='function' && new AbortController()

  async function parse() {
    var opts={headers:headers}

    if(ctrl) opts.signal=ctrl.signal

    var res=await fetch(s.url,opts)

    if(!res.ok) return []

    var lines=(await res.text()).trim().split(/\r?\n/)

    if(lines[0].trim()!=='#EXTM3U') return []

    var out=[], attrs

    lines.forEach(function(line){
      line=line.trim()

      if(line.indexOf('#EXT-X-STREAM-INF:')===0){
        attrs={}

        line.slice(18).replace(
          /([\w-]+)=("[^"]*"|[^,]*)/g,
          function(_,k,v){
            attrs[k]=v.replace(/"/g,'')
          }
        )

      } else if(attrs && line && line[0]!=='#'){

        var a=attrs
        attrs=null

        try {
          var url=/^https:\/\//i.test(line)
            ? line
            : playlistUrl(line,res.url || s.url)

          if(!/^https:\/\/[a-z0-9.-]+(?::\d+)?\//i.test(url)) return

          out.push({
            url:url,
            format:'HLS',
            height:a.RESOLUTION,
            codec:a.CODECS,
            audio:/mp4a/i.test(a.CODECS || '')?'AAC':'',
            bitrate:a['AVERAGE-BANDWIDTH'] || a.BANDWIDTH
          })

        } catch (_) {}
      }
    })

    ok=true
    return out
  }

  try {
    if(typeof setTimeout!=='function'){
      return await parse()
    }

    return await Promise.race([
      parse(),
      new Promise(function(resolve){
        timer=setTimeout(function(){
          resolve([])
          if(ctrl) ctrl.abort()
        },config.hls)
      })
    ])

  } catch (_) {
    return []

  } finally {
    if(typeof clearTimeout==='function') clearTimeout(timer)
    stats.request('hls',started,ok)
  }
}

function sizeBytes(value) {
  var m=String(value || '').match(
    /^([\d.,]+)\s*([KMGT]?)i?B?$/i
  )

  return m
    ? Number(m[1].replace(',','.'))*
      Math.pow(1024,' KMGT'.indexOf(m[2].toUpperCase()))
    : 0
}

// Original BoxyTV stream card formatting
function streamCard(s,f,info,tv,season,episode) {
  info=info || {}

  var meta=info.data || info
  var parent=String(f.file_name || '')
  var label=String(s.quality || '').trim()
  var original=/^(org|orig|original|source|raw)$/i.test(label)

  var filename=s.filename ||
    s.url.split(/[?#]/)[0].split('/').pop() ||
    ''

  try {
    filename=decodeURIComponent(filename)
  } catch (_) {}

  var own=filename+(original?' '+parent:'')

  function find(text,re) {
    var m=String(text || '').match(re)
    return m?m[0]:''
  }

  // Resolution
  var h=String(s.height || '').replace(/^\d+x/i,'')

  var q=find(
    h+' '+label+' '+own,
    /\b(?:4320|2160|1440|1080|720|576|540|480|360|240)p?\b/i
  )

  if(q){
    q=parseInt(q,10)+'p'
  } else {
    q=({
      UHD:'2160p',
      '4K':'2160p',
      FHD:'1080p',
      HD:'720p',
      SD:'480p'
    })[label.toUpperCase()] || (original?'Original':label)
  }

  // File size
  var size=renditionSize(s.size) ||
    (original?renditionSize(f.file_size_bytes || f.file_size):'')

  // Container format
  var format=find(
    s.format || '',
    /\b(?:mp4|mkv|webm|m4v|mov|avi|m3u8|mpd|ts)\b/i
  ) || find(
    filename,
    /\.(?:mp4|mkv|webm|m4v|mov|avi|m3u8|mpd|ts)$/i
  ).slice(1)

  if(!format && original){
    format=find(parent,/\.\w+$/).slice(1)
  }

  if(isHls(s)){
    format="HLS"
    if(!q) q="Auto"
  }

  // Video codec
  var codec=find(
    (s.codec || '')+' '+own,
    /(?:x26[45]|h\.?26[45]|HEVC|AVC1?|AV1|VP9|hvc1|hev1)/i
  )

  if(/^(avc1?|x264|h\.?264)$/i.test(codec)){
    codec='H.264'
  }

  if(/^(hevc|hvc1|hev1|x265|h\.?265)$/i.test(codec)){
    codec='H.265'
  }

  if(/^(av1|vp9)$/i.test(codec)){
    codec=codec.toUpperCase()
  }

  // Audio codec
  var audio=find(
    (s.audio || '')+' '+own,
    /Atmos|TrueHD|DTS(?:-HD)?|E-?AC-?3|AC-?3|DDP(?:\d\.\d)?|AAC|Opus/i
  )

  // Release source
  var source=find(
    (s.source || '')+' '+own+' '+parent,
    /WEB[ ._-]?DL|WEBRip|Blu[ ._-]?Ray|HDTV|REMUX|DVDRip/i
  ).replace(/web[ ._-]?dl/i,'WEB-DL')

  // Bitrate and estimated file size
  var rate=String(s.bitrate || '').trim()
  var mb=rate.match(/^([\d.]+)\s*(Mbps|kbps|bps)$/i)

  var bps=mb
    ? +mb[1]*({mbps:1e6,kbps:1000,bps:1})[mb[2].toLowerCase()]
    : (/^\d+$/.test(rate) && +rate>=100000 ? +rate : 0)

  var seconds=Number(
    s.duration || f.duration_seconds || f.duration
  )

  var bytes=sizeBytes(
    s.size || (original && (f.file_size_bytes || f.file_size))
  )

  if(!bps && seconds>0 && bytes>0){
    bps=8*bytes/seconds
  }

  if(!size && seconds>0 && bps>0){
    size="~"+renditionSize(Math.round(seconds*bps/8))
  }

  // Title
  var year=find(
    meta.year ||
    meta.release_date ||
    meta.first_air_date ||
    info.year ||
    info.release_date ||
    info.first_air_date ||
    parent,
    /(?:19|20)\d{2}/
  )

  var name=String(
    meta.title || meta.name || info.title || info.name ||
    parent.replace(/\.[^.]+$/,'')
      .replace(/[._]+/g,' ')
      .split(/\b(?:19\d\d|20\d\d|s\d+e\d+|\d{3,4}p|web[- ]?dl|bluray)\b/i)[0]
      .replace(/[\s(-]+$/,'') ||
    'Video'
  ).trim()

  if(!year){
    var titleYear=name.match(/\((19\d{2}|20\d{2})\)/)

    if(titleYear) year=titleYear[1]
  }

  for(var i=0;i<2;i++){

    name=name.replace(
      /\s*\((?:19|20)\d{2}\)\s*$/,''
    ).trim()

    if(tv){
      name=name.replace(
        /(?:\s*[•-]\s*|\s+)S\d+E\d+\s*$/i,''
      ).trim()
    }
  }

  if(!name) name='Video'

  var ep=tv
    ? ' S'+String(season).padStart(2,'0')+
      'E'+String(episode).padStart(2,'0')
    : ''

  q=q || 'Auto'

  var facts=Array.from(new Set([
    format.toUpperCase(),
    codec,
    audio,
    source,
    bps?'~'+(bps/1e6).toFixed(1)+' Mbps':''
  ].filter(Boolean)))

  var lines=[
    '🍿 '+name+ep+(year?' ('+year+')':''),
    '📺 '+q+(size?' - '+size:'')
  ]

  if(facts.length){
    lines.push('🎞️ '+facts.join(' - '))
  }

  var text=lines.join('\n')

  return {
    name:'',
    title:text,
    description:text,
    size:size,
    quality:q,
    url:s.url,
    headers:{
      'User-Agent':agent,
      Referer:'https://www.febcloud.com/',
      'Accept':'*/*'
    }
  }
}

// Intelligent metadata caches
var lookupCache=new Map()
var fileCache=new Map()

function cacheGet(cache,key,ttl,stats){
  if(!ttl) return

  var entry=cache.get(key)

  if(!entry) return

  if(entry.until<=Date.now() || Date.now()-entry.created>=ttl){
    cache.delete(key)
    return
  }

  cache.delete(key)
  cache.set(key,entry)
  stats.hit()

  return entry.value
}

function cachePut(cache,key,value,ttl,limit){
  if(!ttl) return

  cache.delete(key)

  while(cache.size>=limit){
    cache.delete(cache.keys().next().value)
  }

  cache.set(key,{
    value:value,
    created:Date.now(),
    until:Date.now()+ttl
  })
}

async function publicLookup(url,headers,deadline,config,stats,inflight) {
  var isMapping=url.indexOf(mapping)===0
  var ttl=isMapping?config.mappingTTL:config.shareTTL

  var hit=cacheGet(lookupCache,url,ttl,stats)

  if(hit) return hit

  return memoize(inflight,url,async function(){

    var value=await read(
      url,
      headers,
      deadline,
      function(v){
        var d=v.data || {}

        return url.indexOf(mapping)===0
          ? /^\d+$/.test(v.mid || v.id || d.mid || d.id)
          : /\/share\/[\w-]+/.test(d.share_link || d.link)
      },
      config,
      stats,
      isMapping?'mapping':'share'
    )

    if(value && (
      value.id ||
      value.mid ||
      (value.data && (
        value.data.mid ||
        value.data.id ||
        value.data.share_link ||
        value.data.link
      ))
    )){

      var cached=url.indexOf(mapping)===0
        ? {
            id:value.id,
            mid:value.mid,
            title:value.title,
            name:value.name,
            year:value.year,
            release_date:value.release_date,
            first_air_date:value.first_air_date,
            data:value.data && {
              id:value.data.id,
              mid:value.data.mid,
              title:value.data.title,
              name:value.data.name,
              year:value.data.year,
              release_date:value.data.release_date,
              first_air_date:value.data.first_air_date
            }
          }
        : {
            data:{
              share_link:'/share/'+String(
                value.data.share_link || value.data.link
              ).match(/\/share\/([\w-]+)/)[1]
            }
          }

      cachePut(lookupCache,url,cached,ttl,128)
    }

    return value

  },stats)
}

// Cache only metadata, never embedded streaming URLs.
var streamFields=[
  'data',
  'hls_url',
  'm3u8',
  'playlist_url',
  'hls',
  'hls_sources',
  'external_sources',
  'externalSources',
  'sources',
  'streams',
  'qualities'
]

function listingMetadata(files){

  var allowed=[
    'fid',
    'file_name',
    'is_dir',
    'duration',
    'duration_seconds',
    'runtime',
    'file_size',
    'file_size_bytes'
  ]

  var result=[]

  for(var i=0;i<files.length;i++){

    var f=files[i]
    var row={}

    if(streamFields.some(function(k){
      return f[k]!=null
    })) return null

    for(var j=0;j<allowed.length;j++){

      var key=allowed[j]
      var value=f[key]

      if(value==null) continue

      if(typeof value!=='string' &&
         typeof value!=='number' &&
         typeof value!=='boolean'){
        return null
      }

      row[key]=value
    }

    result.push(row)
  }

  return result
}

function copyRows(rows){
  return rows.map(function(row){
    return Object.assign({},row)
  })
}

function episodeMatches(name,season,episode,inFolder) {

  var match=name.match(
    /(?:^|[^a-z0-9])s(\d+)[ ._-]*e(\d+)|\b(\d+)x(\d+)/i
  )

  if(match){
    return +(match[1] || match[3])===+season &&
      +(match[2] || match[4])===+episode
  }

  var ep=name.match(
    /(?:^|[^a-z0-9])(?:episode|ep|e)[ ._-]*(\d+)|^(\d+)\b/i
  )

  return inFolder && ep && +(ep[1] || ep[2])===+episode
}

// Coalesce simultaneous equivalent lookups.
var activeLookups=new Map()

function getStreams(id,type,season,episode) {

  var settings=typeof SCRAPER_SETTINGS==='object' &&
    SCRAPER_SETTINGS || {}

  var config=options(settings)
  var cloud=String(settings.febcloud_ui || '').trim()
  var box=String(settings.febbox_ui || '').trim()

  var key=JSON.stringify([
    id,
    type || 'movie',
    season,
    episode,
    cloud,
    box,
    config
  ])

  if(!activeLookups.has(key)){

    var task=performGetStreams(
      id,type,season,episode,config,cloud,box
    )

    activeLookups.set(key,task)

    task.then(function(){
      activeLookups.delete(key)
    },function(){
      activeLookups.delete(key)
    })
  }

  return activeLookups.get(key).then(function(rows){

    return rows.map(function(row){

      return Object.assign({},row,{
        headers:Object.assign({},row.headers)
      })
    })
  })
}

// Main stream extractor
async function performGetStreams(
  id,type,season,episode,config,cloud,box
){

  type=type || 'movie'

  if(!/^\d+$/.test(id) || !/^(movie|tv)$/.test(type)){
    return []
  }

  var tv=type==='tv'

  if(tv && (!/^\d+$/.test(season) || !/^[1-9]\d*$/.test(episode))){
    return []
  }

  var stats=profile(config)
  var useBox=box && !cloud
  var token=(useBox?box:cloud).replace(/^ui=/,'')

  if(token && /[;\s,"\\]/.test(token)) return []

  var host=useBox
    ? 'https://www.febbox.com'
    : 'https://www.febcloud.com'

  var headers={
    'User-Agent':agent,
    Referer:host+'/',
    'Accept-Language':'en'
  }

  var results=[]
  var seen=new Set()
  var deadline=Date.now()+config.deadline

  var pending=new Map()
  var hlsMemo=new Map()
  var usedListings=new Set()

  var limitFiles=limiter(config.parallelFiles)
  var limitHls=limiter(config.parallelHls)

  var stageStart=stats.start()
  var stage='ShowBox mapping'

  try {

    var path=type+'/'+id+(tv?'/'+season+'/'+episode:'')
    var seriesKey=type+'/'+id

    var info=seriesKey==='tv/253376'
      ? {mid:23506,title:'The Girlfriend'}
      : await publicLookup(
          mapping+path,
          undefined,
          deadline,
          config,
          stats,
          pending
        )

    var mid=info.mid ||
      info.id ||
      (info.data && (info.data.mid || info.data.id))

    if(!/^\d+$/.test(mid)) throw new Error()

    stats.stage('mapping',stageStart)
    stageStart=stats.start()
    stage='share lookup'

    var sharePath='/mbp/to_share_page?box_type='+
      (tv?2:1)+'&mid='+mid+'&json=1'

    var share

    try {

      share=await publicLookup(
        host+sharePath,
        headers,
        deadline,
        config,
        stats,
        pending
      )

    } catch(err) {

      if(!useBox) throw err

      host='https://www.febcloud.com'
      headers.Referer=host+'/'
      token=''

      share=await publicLookup(
        host+sharePath,
        headers,
        deadline,
        config,
        stats,
        pending
      )
    }

    var key=String(
      share.data && (share.data.share_link || share.data.link)
    ).match(/\/share\/([\w-]+)/)

    if(!key) throw new Error()

    stats.stage('share',stageStart)
    stageStart=stats.start()
    stage='file listing'

    // Cached file listings and parallel pagination
    async function list(parent){

      var base=host+'/file/file_share_list?share_key='+key[1]+
        (parent?'&parent_id='+encodeURIComponent(parent):'')

      usedListings.add(base)

      var cached=cacheGet(
        fileCache,base,config.listTTL,stats
      )

      if(cached) return copyRows(cached)

      return memoize(pending,base,async function(){

        var all=[]
        var ids=new Set()
        var complete=true
        var page=1

        async function fetchPage(n){

          try {

            return (await read(
              base+'&page='+n,
              headers,
              deadline,
              function(v){
                return v.data &&
                  Array.isArray(v.data.file_list) &&
                  (n>1 || v.data.file_list.length>0)
              },
              config,
              stats,
              'listing'
            )).data

          } catch(_){

            complete=false
            return null
          }
        }

        function append(payload){

          var before=all.length

          payload.file_list.forEach(function(file){

            if(file && file.fid!=null && !ids.has(file.fid)){
              ids.add(file.fid)
              all.push(file)
            }
          })

          return before!==all.length
        }

        function more(payload,n){

          return Number(payload.has_more || payload.has_next) ||
            n<Number(payload.total_pages || payload.last_page) ||
            all.length<Number(payload.total)
        }

        var payload=await fetchPage(page)

        while(payload){

          if(!append(payload)){
            if(more(payload,page)) complete=false
            break
          }

          if(!more(payload,page)) break

          var last=Number(
            payload.total_pages || payload.last_page
          )

          if(Number.isInteger(last) &&
            last>page &&
            config.parallelPages>1
          ){

            var count=Math.min(
              last-page,config.parallelPages
            )

            var numbers=[]

            for(var i=1;i<=count;i++){
              numbers.push(page+i)
            }

            var batch=await Promise.all(numbers.map(fetchPage))
            var stopped=false

            for(var j=0;j<batch.length;j++){

              page=numbers[j]
              payload=batch[j]

              if(!payload){
                complete=false
                stopped=true
                break
              }

              if(!append(payload)){
                complete=false
                stopped=true
                break
              }

              if(!more(payload,page)){
                stopped=true
                break
              }
            }

            if(stopped) break
          }

          page++
          payload=await fetchPage(page)
        }

        if(complete && all.length){

          var safe=listingMetadata(all)

          if(safe){
            cachePut(
              fileCache,
              base,
              safe,
              config.listTTL,
              128
            )
          }
        }

        return copyRows(all)

      },stats)
    }

    var files=await list()

    // TV season and episode matching
    if(tv){

      var pattern=new RegExp(
        '(?:^|[ ._-])s(?:eason)?[ ._-]*0*'+
        Number(season)+
        '(?:$|[ ._-])',
        'i'
      )

      var folders=files.filter(function(f){
        return Number(f.is_dir) && pattern.test(f.file_name)
      })

      var groups=await Promise.all(folders.map(function(f){
        return list(f.fid)
      }))

      files=files.filter(function(f){
        return episodeMatches(
          String(f.file_name),season,episode,false
        )
      })

      groups.forEach(function(group){

        files=files.concat(group.filter(function(f){

          return episodeMatches(
            String(f.file_name),season,episode,true
          )
        }))
      })

      var fileIds=new Set()

      files=files.filter(function(f){

        if(fileIds.has(f.fid)) return false

        fileIds.add(f.fid)
        return true
      })
    }

    if(seriesKey==='tv/253376'){

      files=files.filter(function(f){

        return !/^my[ ._-]+girlfriend[ ._-]+is[ ._-]+the[ ._-]+man\b/i.test(f.file_name)
      })
    }

    stats.stage('listing',stageStart)
    stageStart=stats.start()
    stage='video qualities'

    // Parallel quality extraction
    await Promise.all(files.filter(function(f){

      return !Number(f.is_dir) &&
        /\.(mp4|mkv|m4v|mov|webm|avi|ts|m3u8|mpg|mpeg)$/i.test(f.file_name)

    }).map(function(f){

      return limitFiles(async function(){

        try {

          var requestHeaders={
            'User-Agent':agent,
            Referer:host+'/',
            'X-Requested-With':'XMLHttpRequest'
          }

          if(token){
            requestHeaders.Cookie='ui='+token
          }

          if(!f.duration && !f.duration_seconds){
            f.duration=Number(f.runtime) ||
              (path==='tv/253376/1/1'?3120:0)
          }

          var data={}

          try {

            var qualityUrl=host+
              '/console/video_quality_list?fid='+
              encodeURIComponent(f.fid)+
              '&share_key='+key[1]

            data=await memoize(
              pending,
              qualityUrl,
              function(){

                return read(
                  qualityUrl,
                  requestHeaders,
                  deadline,
                  function(v){
                    return Object.keys(v).length>0
                  },
                  config,
                  stats,
                  'qualities'
                )
              },
              stats
            )

            if(data.login_required){

              console.warn(
                'UltraBoxy: FebCloud sign-in required for qualities'
              )
            }

          } catch (_) {

            console.warn('UltraBoxy: quality request failed')
          }

          var sources=streamRows(data)
          var byUrl=new Map()

          sources.forEach(function(s){
            byUrl.set(s.url,s)
          })

          function includeExtra(value,hls){

            if(!value) return

            var rows=streamRows(
              hls?{hls:value}:{sources:value}
            )

            rows.forEach(function(row){

              var prior=byUrl.get(row.url)

              if(!prior){

                sources.push(row)
                byUrl.set(row.url,row)

              } else {

                Object.keys(row).forEach(function(k){

                  if(!prior[k]){
                    prior[k]=row[k]
                  }
                })
              }
            })
          }

          ;[f,f.data,data,data.data].forEach(function(item){

            if(!item || typeof item!=='object') return

            ;[
              item.hls_url,
              item.m3u8,
              item.playlist_url,
              item.hls,
              item.hls_sources
            ].forEach(function(v){
              includeExtra(v,true)
            })

            ;[
              item.external_sources,
              item.externalSources,
              item.sources,
              item.streams,
              item.qualities
            ].forEach(function(v){
              includeExtra(v,false)
            })

            if(Array.isArray(item)){
              includeExtra(item,false)
            }
          })

          // Avoid duplicate manifest requests.
          var children=config.expandHls

            ? await Promise.all(sources.map(function(s){

                if(!isHls(s)) return []

                if(hlsMemo.has(s.url)){

                  stats.dedup()

                } else {

                  var manifest=limitHls(function(){

                    return variants(
                      s,headers,config,stats
                    )
                  })

                  hlsMemo.set(s.url,manifest)

                  manifest.then(function(rows){

                    if(!rows.length &&
                      hlsMemo.get(s.url)===manifest
                    ){
                      hlsMemo.delete(s.url)
                    }
                  })
                }

                return hlsMemo.get(s.url).then(function(rows){

                  return rows.map(function(row){

                    return Object.assign({},row,{
                      duration:s.duration
                    })
                  })
                })
              }))

            : []

          sources.concat.apply(sources,children).forEach(function(s){

            if(seen.has(s.url)) return

            try {

              var row=streamCard(
                s,f,info,tv,season,episode
              )

              row.headers.Referer=host+'/'

              results.push(row)
              seen.add(s.url)

            } catch (_) {

              console.warn(
                'UltraBoxy: skipped malformed stream metadata'
              )
            }
          })

        } catch (_) {}
      })
    }))

  } catch (_) {}

  stats.stage(
    stage==='video qualities'?'qualities_and_hls':stage,
    stageStart
  )

  // Invalidate cached metadata after an unsuccessful lookup.
  if(!results.length){

    lookupCache.delete(mapping+path)

    if(sharePath){
      lookupCache.delete(host+sharePath)
    }

    usedListings.forEach(function(key){
      fileCache.delete(key)
    })

    console.error(
      'UltraBoxy: no playable sources at '+stage+
      '. Check your host and sign-in.'
    )
  }

  stats.report(results.length)

  return boxDisplay(results)
}

// Nuvio provider settings
function onSettings(){

  return [
    {
      type:'info',
      description:'Use one provider. Settings may be visible and stored as plain text. FebCloud takes priority.'
    },
    {
      type:'text',
      key:'febcloud_ui',
      label:'FebCloud UI',
      placeholder:'Private FebCloud UI value',
      defaultValue:''
    },
    {
      type:'text',
      key:'febbox_ui',
      label:'FebBox UI',
      placeholder:'Private FebBox UI value',
      defaultValue:''
    },
    {
      type:'text',
      key:'expand_hls',
      label:'Expand HLS variants (true/false)',
      defaultValue:'true'
    },
    {
      type:'text',
      key:'performance_logs',
      label:'Performance logs (true/false)',
      defaultValue:'true'
    },
    {
      type:'text',
      key:'mapping_cache_ms',
      label:'Mapping metadata cache (ms)',
      defaultValue:'86400000'
    },
    {
      type:'text',
      key:'share_cache_ms',
      label:'Share metadata cache (ms)',
      defaultValue:'300000'
    },
    {
      type:'text',
      key:'file_cache_ms',
      label:'Safe listing cache (ms)',
      defaultValue:'300000'
    },
    {
      type:'text',
      key:'pagination_concurrency',
      label:'Concurrent listing pages',
      defaultValue:'4'
    },
    {
      type:'text',
      key:'quality_concurrency',
      label:'Concurrent quality requests (0 = unlimited)',
      defaultValue:'0'
    },
    {
      type:'text',
      key:'hls_concurrency',
      label:'Concurrent HLS requests (0 = unlimited)',
      defaultValue:'0'
    },
    {
      type:'text',
      key:'deadline_ms',
      label:'Lookup deadline (ms)',
      defaultValue:'30000'
    },
    {
      type:'text',
      key:'initial_timeout_ms',
      label:'Initial request timeout (ms)',
      defaultValue:'20000'
    },
    {
      type:'text',
      key:'retry_timeout_ms',
      label:'Retry timeout (ms)',
      defaultValue:'4000'
    },
    {
      type:'text',
      key:'hls_timeout_ms',
      label:'HLS request timeout (ms)',
      defaultValue:'900'
    }
  ]
}

// Original multiline display
function boxDisplay(rows){

  rows.forEach(function(row){

    row.name=''
    row.resolution=row.quality
    row.fileSize=row.size || ''
    row.quality=row.title
    row.size=''
  })

  return rows
}

// Nuvio exports
module.exports={
  getStreams:getStreams,
  onSettings:onSettings
}
