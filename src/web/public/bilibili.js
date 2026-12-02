'use strict';
(() => {
  const dialog = $('bilibili-dialog');
  if (!dialog) return;
  const status = $('bilibili-status'), error = $('bilibili-error');
  const scan = $('bilibili-scan'), qr = $('bilibili-qr');
  const start = $('bilibili-start'), check = $('bilibili-check');
  let imageUrl, request, timer;
  const publicationPanel = $('bilibili-publication');
  const publicationFrame = $('bilibili-publication-frame');
  const publicationError = $('bilibili-publication-error');
  let publication, publicationImage, publicationLoad, publicationBusy = false;
  let liveAvailable = false, stageShown, liveTimer, renderKey, pointer;
  let receiptTimer, acceptedUntil = 0;
  let gestureQueue = Promise.resolve(), lastWheel = 0;
  const errors = {
    BILIBILI_BROWSER_START_FAILED: '隔离浏览器启动失败，请重新获取二维码。',
    BILIBILI_PAGE_UNAVAILABLE: '暂时打不开 B 站账号页面，请稍后重试。',
    BILIBILI_QR_UNAVAILABLE: '没有读到当前官网二维码，请重新获取。',
    BILIBILI_IDENTITY_RISK_CONTROL: 'B 站此时限制账号查询，登录状态待确认。',
    BILIBILI_IDENTITY_INVALID: 'B 站返回了无法识别的账号回执，登录状态待确认。',
    BILIBILI_IDENTITY_UNAVAILABLE: 'B 站暂未返回账号状态，请稍后检查。',
    BILIBILI_CAPTURE_UNAVAILABLE: '账号服务暂时无法连接，请稍后重试。',
    LOCAL_AUTH_REQUIRED: '请先完成工作台认证。',
    BILIBILI_VIDEO_SETTINGS_INVALID: '有设置不符合取值范围，请核对数字、选项及提示词。',
    BILIBILI_VIDEO_NOT_PREPARED: '本地还没有识别结果，请先备片。',
    BILIBILI_VIDEO_JOB_NOT_FOUND: '未找到原任务，可以按视频 BV 号核对或重新备片。',
    BILIBILI_VIDEO_JOB_AMBIGUOUS: '有多个任务匹配该前缀，请使用 J 短号或完整任务号。',
  };

  function clearPublicationImage() {
    clearTimeout(liveTimer);
    publicationLoad?.abort();
    if (publicationImage) URL.revokeObjectURL(publicationImage);
    publicationImage = undefined;
    publicationFrame.hidden = true;
    delete publicationFrame.dataset.live;
    publicationFrame.removeAttribute('src');
  }

  async function showPublicationImage(id, stage) {
    clearTimeout(liveTimer);
    publicationLoad?.abort();
    stageShown = stage;
    delete publicationFrame.dataset.live;
    const controller = publicationLoad = new AbortController();
    await loadPublicationFrame(controller, id, stage);
  }

  async function loadPublicationFrame(controller, id, stage) {
    try {
      const params = new URLSearchParams({ requestId: id, stage });
      const res = await fetch('/api/bilibili/publication-frame?' + params, {
        headers: { Authorization: 'Bearer ' + token }, signal: controller.signal, cache: 'no-store',
      });
      if (!res.ok) throw Error('BILIBILI_EVIDENCE_NOT_FOUND');
      const blob = await res.blob();
      if (controller.signal.aborted) return;
      const previous = publicationImage;
      publicationImage = URL.createObjectURL(blob);
      publicationFrame.src = publicationImage;
      publicationFrame.hidden = false;
      if (previous) URL.revokeObjectURL(previous);
      if (stage === 'live' && liveAvailable) publicationFrame.dataset.live = 'true';
    } catch {
      if (!controller.signal.aborted && stage !== 'live') publicationError.textContent = '未能读取此阶段的官网截图。';
    } finally {
      if (!controller.signal.aborted && stage === 'live' && liveAvailable && dialog.open)
        liveTimer = setTimeout(() => void loadPublicationFrame(controller, id, stage), 600);
    }
  }

  function renderPublication(data) {
    const prior = publication;
    if (prior && data.publication?.requestId === prior.requestId &&
      ((data.publication.recordedAt ?? 0) < (prior.recordedAt ?? 0) ||
       prior.status === 'confirmed' && data.publication.status === 'accepted')) return;
    publication = data.publication;
    liveAvailable = data.live === true;
    publicationPanel.hidden = !publication;
    if (!publication) { clearPublicationImage(); return; }
    const descriptions = {
      manual_ready: '原动态已填入，等你在官网画面中操作。',
      needs_human_confirmation: liveAvailable
        ? 'B 站要求先阅读使用规范，再在官网画面中确认发送。'
        : '原确认窗口已关闭。此动态尚未提交。',
      confirming: '正在等待官网回执…',
      confirmed: '已发布 · 已确认公开可见',
      accepted: 'B 站已受理 · 正在核对公开可见性',
      verification_required: liveAvailable ? '请在官网画面中处理安全验证。' : '官网要求人工安全验证。',
      rejected: 'B 站明确拒绝了这次提交。',
      risk_control: 'B 站限制了这次提交，请看下方官网画面。',
      unknown: '提交结果待核对，请保留原回执。',
      failed: liveAvailable ? '官网尚未发出提交请求，可继续查看页面。' : '未确认发出提交请求。',
    };
    const statusNode = $('bilibili-publication-status');
    const text = (descriptions[publication.status] || publication.status) +
      (publication.message && publication.status !== 'needs_human_confirmation' ? ' ' + publication.message : '');
    if (statusNode.textContent !== text) statusNode.textContent = text;
    const receipt = $('bilibili-publication-receipt');
    receipt.dataset.status = publication.status;
    const id = /^[1-9]\d{0,23}$/.test(publication.dynamicId ?? '') ? publication.dynamicId : undefined;
    const parts = [id && '动态 ID ' + id,
      Number.isInteger(publication.platformCode) && '平台代码 ' + publication.platformCode,
      publication.recordedAt && '回执于 ' + new Date(publication.recordedAt).toLocaleString('zh-CN', { timeZone: 'Asia/Hong_Kong' }) + '（香港时间）',
    ].filter(Boolean);
    const details = $('bilibili-publication-details'), link = $('bilibili-publication-link');
    details.hidden = !parts.length;
    if (details.textContent !== parts.join(' · ')) details.textContent = parts.join(' · ');
    link.hidden = !id;
    if (id) link.href = 'https://www.bilibili.com/opus/' + id;
    if (publication.status === 'accepted' && (prior?.status !== 'accepted' || prior.requestId !== publication.requestId))
      acceptedUntil = Date.now() + 35_000;
    if (prior?.requestId === publication.requestId && prior.status !== 'accepted' && prior.status !== 'confirmed' &&
      ['accepted', 'confirmed'].includes(publication.status)) receipt.scrollIntoView({ block: 'nearest' });
    scheduleReceiptRefresh();
    $('bilibili-publication-interaction').hidden = !liveAvailable;
    $('bilibili-publication-rules').hidden = publication.status !== 'needs_human_confirmation';
    const history = data.evidence ?? [];
    const stages = liveAvailable ? ['live', ...history] : history;
    const key = [publication.requestId, ...stages].join('/');
    if (renderKey === key && publicationImage) return;
    renderKey = key;
    const labels = { live: '官网实时画面', before: '点击发布前', rules: '官网规范弹窗', after: '点击后的官网回执' };
    $('bilibili-publication-steps').replaceChildren(...stages.map(stage => {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'quiet-button';
      button.textContent = labels[stage] || stage;
      button.onclick = () => void showPublicationImage(publication.requestId, stage);
      return button;
    }));
    if (stages.length) void showPublicationImage(publication.requestId, liveAvailable ? 'live' : stages.at(-1));
  }

  function scheduleReceiptRefresh() {
    clearTimeout(receiptTimer);
    if (dialog.open && (liveAvailable || publication?.status === 'accepted' && Date.now() < acceptedUntil)) {
      receiptTimer = setTimeout(() => void refreshPublication(), liveAvailable ? 1800 : 2800);
    } else if (dialog.open && publication?.status === 'accepted') {
      $('bilibili-publication-status').textContent = 'B 站已受理 · 公开可见性待确认';
    }
  }

  async function refreshPublication() {
    if (publicationBusy || !dialog.open) return;
    publicationBusy = true;
    publicationError.textContent = '';
    try {
      const result = await api('bilibili/publication');
      if (dialog.open) renderPublication(result);
    } catch (failure) {
      if (dialog.open) publicationError.textContent = errors[failure.message] || '操作未完成（' + failure.message + '）。';
    } finally {
      publicationBusy = false;
      scheduleReceiptRefresh();
    }
  }

  function position(event) {
    const rect = publicationFrame.getBoundingClientRect();
    return {
      x: Math.max(0, Math.min(1199, Math.floor((event.clientX - rect.left) * 1200 / rect.width))),
      y: Math.max(0, Math.min(899, Math.floor((event.clientY - rect.top) * 900 / rect.height))),
    };
  }

  function sendGesture(kind, point, delta, requestId = publication?.requestId) {
    gestureQueue = gestureQueue.then(async () => {
      try {
        const data = await api('bilibili/publication-input', { requestId, kind, ...point, ...(delta === undefined ? {} : { delta }) });
        if (dialog.open && requestId === publication?.requestId) renderPublication(data);
      } catch (failure) {
        if (dialog.open && requestId === publication?.requestId) {
          publicationError.textContent = errors[failure.message] || '官网操作未完成（' + failure.message + '）。';
          await refreshPublication();
        }
      }
    });
  }

  const canInteract = () => dialog.open && liveAvailable && stageShown === 'live' &&
    publicationFrame.dataset.live === 'true';
  publicationFrame.addEventListener('pointerdown', event => {
    if (!canInteract() || event.button !== 0 || pointer) return;
    pointer = { id: event.pointerId, requestId: publication.requestId, start: position(event), dragged: false, lastMove: 0 };
    publicationFrame.setPointerCapture(event.pointerId);
    event.preventDefault();
  });
  publicationFrame.addEventListener('pointermove', event => {
    if (!pointer || event.pointerId !== pointer.id) return;
    const point = position(event);
    if (!pointer.dragged && Math.hypot(point.x - pointer.start.x, point.y - pointer.start.y) >= 6) {
      pointer.dragged = true;
      sendGesture('pointer_down', pointer.start, undefined, pointer.requestId);
    }
    if (pointer.dragged && performance.now() - pointer.lastMove > 110) {
      pointer.lastMove = performance.now();
      sendGesture('pointer_move', point, undefined, pointer.requestId);
    }
  });
  function finishPointer(event, cancelled) {
    const current = pointer;
    if (!current || event.pointerId !== current.id) return;
    pointer = undefined;
    if (publicationFrame.hasPointerCapture(event.pointerId)) publicationFrame.releasePointerCapture(event.pointerId);
    const point = cancelled ? current.start : position(event);
    if (current.dragged) {
      sendGesture('pointer_move', point, undefined, current.requestId);
      sendGesture('pointer_up', point, undefined, current.requestId);
    } else if (!cancelled) sendGesture('click', point, undefined, current.requestId);
  }
  publicationFrame.addEventListener('pointerup', event => finishPointer(event, false));
  publicationFrame.addEventListener('pointercancel', event => finishPointer(event, true));
  publicationFrame.addEventListener('wheel', event => {
    if (!canInteract()) return;
    event.preventDefault();
    if (performance.now() - lastWheel < 100) return;
    lastWheel = performance.now();
    const units = event.deltaMode === 1 ? 32 : event.deltaMode === 2 ? 550 : 1;
    sendGesture('scroll', position(event), Math.max(-900, Math.min(900, event.deltaY * units)));
  }, { passive: false });

  function clearImage() {
    scan.hidden = true;
    qr.removeAttribute('src');
    if (imageUrl) URL.revokeObjectURL(imageUrl);
    imageUrl = undefined;
  }

  async function loadImage(signal) {
    const response = await fetch('/api/bilibili/qr', {
      headers: { Authorization: 'Bearer ' + token },
      signal,
      cache: 'no-store',
    });
    if (!response.ok) throw Error((await response.json()).error || 'BILIBILI_QR_UNAVAILABLE');
    const image = await response.blob();
    if (signal.aborted) return;
    imageUrl = URL.createObjectURL(image);
    qr.src = imageUrl;
    scan.hidden = false;
  }

  async function refresh(action, automatic = false) {
    if (request || !dialog.open) return;
    clearTimeout(timer);
    const controller = new AbortController();
    request = controller;
    if (!automatic) {
      start.disabled = check.disabled = true;
      error.textContent = '';
    }
    if (action === 'start') {
      clearImage();
      status.textContent = '正在打开 B 站官网登录页…';
    }
    try {
      const result = action
        ? await api('bilibili/' + action, {}, controller.signal)
        : await api('bilibili', undefined, controller.signal);
      if (controller.signal.aborted) return;
      if (result.state !== 'waiting_scan') clearImage();
      start.textContent = result.state === 'waiting_scan' || result.state === 'expired' ? '重新获取二维码' : '获取登录二维码';
      start.hidden = result.state === 'logged_in';
      if (result.state === 'logged_in') {
        status.textContent = '已登录 · ' + result.identity.name + ' · UID ' + result.identity.uid;
      } else if (result.state === 'waiting_scan') {
        status.textContent = '等待扫码或在手机上确认登录。';
        if (!imageUrl) await loadImage(controller.signal);
        if (!controller.signal.aborted) timer = setTimeout(() => void refresh('check', true), 3000);
      } else if (result.state === 'expired') {
        status.textContent = '本次扫码窗口已关闭，请重新获取二维码。';
      } else {
        status.textContent = result.state === 'signed_out' ? '未登录。' : '请获取二维码，或检查已有会话。';
      }
      error.textContent = '';
    } catch (failure) {
      if (controller.signal.aborted) return;
      error.textContent = errors[failure.message] || '操作未完成（' + failure.message + '）。';
      if (action === 'start' || !imageUrl) status.textContent = '登录状态待确认。';
    } finally {
      if (request === controller) {
        request = undefined;
        start.disabled = check.disabled = false;
      }
    }
  }

  const tabs = [...dialog.querySelectorAll('[data-bilibili-tab]')];
  const hk = new Intl.DateTimeFormat('zh-HK', {
    timeZone: 'Asia/Hong_Kong', dateStyle: 'short', timeStyle: 'short',
  });
  const stamp = value => value == null ? '—' : hk.format(value) + '（香港）';
  const timecode = value => {
    const seconds = Math.max(0, Math.floor(Number(value) || 0));
    return [Math.floor(seconds / 60), seconds % 60].map(part => String(part).padStart(2, '0')).join(':');
  };
  const make = (tag, text) => {
    const element = document.createElement(tag);
    if (text !== undefined) element.textContent = text;
    return element;
  };
  const button = (label, click) => {
    const node = make('button', label);
    node.type = 'button';
    node.className = 'quiet-button';
    node.onclick = click;
    return node;
  };
  const infoLine = (parent, text) => {
    const p = make('p', text);
    p.className = 'hint';
    parent.append(p);
  };
  const labels = {
    popular: '热门', search: '关键词搜索', up_videos: 'UP 投稿', video_info: '公开资料', owner: '主人备片', prepare: '肥鱼备片',
    queued: '排队中', leased: 'Windows 处理中', syncing: '同步文字观影包', unknown: '等待原任务回执', failed: '未完成', ready: '已就绪',
    metadata: '查询视频资料', download: '下载视频', asr: '转写台词', align: '对齐台词', frames: '抽帧与去重', vision: '识别画面', pack: '整理观影包',
    downloading: '下载视频', transcribing: '转写台词', extracting_frames: '抽帧与去重', saving: '整理观影包',
  };
  let tab = 'account', nextVideo, videoTimer, videoLoading, listSignature, currentVideo, nextLine, defaultSettings, timelineToken = 0;
  const videoMessage = $('bilibili-videos-message');
  const videoError = err => errors[err.message] || err.message;
  const showMessage = result => { videoMessage.textContent = result?.message || result?.error || '已保存。'; };
  const buttonAction = async (route, data, trigger) => {
    if (trigger) trigger.disabled = true;
    try {
      showMessage(await api('bilibili/' + route, data));
      await refreshVideos();
    } catch (err) {
      videoMessage.textContent = videoError(err);
    } finally {
      if (trigger) trigger.disabled = false;
    }
  };
  function displayFollows(values) {
    const rows = values.map(value => {
      const row = make('li');
      row.append(make('strong', (value.name || 'UP 主') + ' · UID ' + value.uid));
      infoLine(row, [stamp(value.followedAt), value.source === 'fish' ? '肥鱼自主关注' : '主人添加',
        value.active ? '关注中' : '已取消 · ' + stamp(value.unfollowedAt)].join(' · '));
      if (value.reason) row.append(make('p', value.reason));
      row.append(button(value.active ? '取消关注' : '恢复关注', event =>
        void buttonAction('video-follow', {action: value.active ? 'unfollow' : 'follow', uid: value.uid}, event.currentTarget)));
      return row;
    });
    $('bilibili-follow-list').replaceChildren(...(rows.length ? rows : [make('li', '还没有关注记录。')]));
  }
  function displayVideo(item) {
    const row = make('li');
    const link = make('a', item.title);
    link.href = 'https://www.bilibili.com/video/' + encodeURIComponent(item.bvid) + '/?p=' + item.page;
    link.rel = 'noopener';
    link.target = '_blank';
    row.append(link);
    infoLine(row, [item.bvid, 'P' + item.page, item.author, item.durationSeconds == null ? '' : timecode(item.durationSeconds),
      labels[item.sourceMode] || item.sourceMode, item.sourceQuery, stamp(item.discoveredAt)].filter(Boolean).join(' · '));
    if (item.jobStatus || item.totalLines) {
      const stage = item.stage && item.stage !== item.jobStatus ? ' · ' + (labels[item.stage] || item.stage) : '';
      const progress = item.progress?.total != null ? ' · ' + (item.progress.done ?? 0) + '/' + item.progress.total : '';
      infoLine(row, (item.jobId ? item.jobId + ' · ' : '') + (labels[item.jobStatus] || '已就绪') + stage + progress + (item.message ? ' · ' + item.message : ''));
    }
    if (item.totalLines) {
      const progress = make('progress');
      progress.max = item.totalLines;
      progress.value = item.watchedLines;
      progress.setAttribute('aria-label', '已看 ' + item.watchedLines + '/' + item.totalLines + ' 行');
      row.append(progress);
      infoLine(row, '已看 ' + item.watchedLines + '/' + item.totalLines + ' 行');
    }
    const actions = make('div');
    actions.className = 'bilibili-actions';
    if (item.totalLines) actions.append(button('识别结果', () => void showTimeline(item)));
    const started = ['queued','leased','syncing','unknown'].includes(item.jobStatus);
    if (started) {
      actions.append(button('查询原任务', event => void buttonAction('video-job', {jobId: item.jobId}, event.currentTarget)));
    } else {
      actions.append(button(item.totalLines ? '重跑识别' : '备片', event =>
        void buttonAction('video-prepare', {bvid: item.bvid, page: item.page, forceReprocess: !!item.totalLines}, event.currentTarget)));
    }
    row.append(actions);
    return row;
  }
  async function refreshVideos(offset = 0) {
    if (videoLoading) await videoLoading;
    clearTimeout(videoTimer);
    const load = (async () => {
      try {
        const data = await api('bilibili/videos?offset=' + offset);
        const worker = data.windows;
        $('bilibili-worker').textContent = !worker?.bridgeAvailable ? 'Windows 桥接不可用。已备片的视频仍可看。' :
          (worker.workerOnline ? 'Windows Worker 在线' : 'Windows Worker 离线') +
          ' · ' + (worker.capabilities?.length ? worker.capabilities.join('、') : '尚未上报视频能力');
        const signature = JSON.stringify([data.videos, data.follows, data.nextOffset]);
        if (offset || signature !== listSignature) {
          displayFollows(data.follows);
          const rows = data.videos.map(displayVideo);
          if (offset) $('bilibili-found-list').append(...rows);
          else $('bilibili-found-list').replaceChildren(...(rows.length ? rows : [make('li', '还没有发现的视频。')]));
          listSignature = offset ? undefined : signature;
          nextVideo = data.nextOffset;
          $('bilibili-videos-more').hidden = nextVideo == null;
        }
        if (!offset && tab === 'videos' && dialog.open && data.videos.some(video => ['queued','leased','unknown','syncing'].includes(video.jobStatus))) {
          videoTimer = setTimeout(() => void refreshVideos(), 6000);
        }
      } catch (err) {
        videoMessage.textContent = videoError(err);
      }
    })();
    videoLoading = load;
    try { await load; } finally { if (videoLoading === load) videoLoading = undefined; }
  }
  async function showTimeline(item, offset = 0, jump = false) {
    const token = ++timelineToken;
    const pane = $('bilibili-timeline'), title = $('bilibili-timeline-heading'), summary = $('bilibili-timeline-summary');
    pane.hidden = false;
    currentVideo = item;
    if (!offset || jump) {
      title.textContent = item.title + ' · P' + item.page;
      summary.textContent = '正在读取本地识别结果…';
      $('bilibili-timeline-lines').replaceChildren();
      $('bilibili-timeline-more').hidden = true;
      title.focus();
    }
    try {
      const query = new URLSearchParams({bvid:item.bvid,page:item.page,offset});
      const data = await api('bilibili/video-timeline?' + query);
      if (token !== timelineToken) return;
      summary.textContent = [
        '转写 ' + (data.models?.asr || '未上报模型'), '识图 ' + (data.models?.vision || '未上报模型'),
        data.stats?.originalFrames != null ? '帧数 ' + data.stats.originalFrames + ' → ' + (data.stats.uniqueFrames ?? '—') : '',
        data.stats?.cacheHits != null ? '缓存命中 ' + data.stats.cacheHits : '',
        data.stats?.elapsedSec != null ? '耗时 ' + data.stats.elapsedSec + ' 秒' : '',
        '肥鱼已看 ' + data.watchedLines + '/' + data.totalLines + ' 行',
      ].filter(Boolean).join(' · ');
      const list = $('bilibili-timeline-lines');
      for (const line of data.lines) {
        const current = line.index + 1 === data.watchedLines;
        const row = make('li');
        if (current) row.setAttribute('aria-current', 'true');
        row.append(make('strong', timecode(line.startMs / 1000) + '–' + timecode(line.endMs / 1000) +
          ' · ' + (line.type === 'silent' ? '无台词画面' : '台词') + (current ? ' · 肥鱼当前断点' : '')));
        if (line.frameId) infoLine(row, line.frameId + (line.sameFrameAsPrev ? ' · 复用上帧' : ''));
        if (line.text) row.append(make('p', 'ASR 原文 · ' + line.text));
        if (line.scene) row.append(make('p', '画面 · ' + line.scene));
        if (line.screenText) row.append(make('p', '屏幕文字 · ' + line.screenText));
        list.append(row);
      }
      const jumpButton = $('bilibili-timeline-jump');
      jumpButton.hidden = !data.watchedLines;
      jumpButton.onclick = () => void showTimeline(item, Math.floor((data.watchedLines - 1) / 30) * 30, true);
      if (jump) list.querySelector('[aria-current=true]')?.scrollIntoView({block:'nearest'});
      nextLine = data.nextOffset;
      $('bilibili-timeline-more').hidden = nextLine == null;
    } catch (err) {
      if (token === timelineToken) summary.textContent = videoError(err);
    }
  }

  const settingGroups = [
    ['功能与探索', [
      ['enabled','允许肥鱼看 B 站视频','check'], ['explorationEnabled','允许自由探索刷 B 站','check'],
      ['allowAutoFollow','允许肥鱼自主关注或取消关注','check'],
      ['explorationDiscoveryMode','探索发现策略','select',[['mixed','混合发现'],['followed_first','优先关注的 UP'],['popular_only','只推荐热门']]],
      ['explorationKeywords','探索关键词，每行一条，最多 20 条','keywords'],
      ['maxFollowedUps','关注数量上限','number',1,200], ['maxActiveWatchingInPrompt','探索提示附带的在追视频数','number',0,5],
    ]],
    ['观看节奏', [
      ['defaultWatchMode','默认观看方式','select',[['scene','逐幕'],['line','逐句']]],
      ['maxSceneLines','逐幕最多台词行数','number',1,12], ['maxSceneSec','单幕最长秒数','number',5,90],
    ]],
    ['下载、抽帧与去重', [
      ['maxDurationSec','视频时长上限（秒）','number',60,14400], ['maxHeight','下载分辨率上限','select',[360,480,720]],
      ['silentGapSec','无台词时的抽帧间隔（秒）','number',3,30], ['frameMaxWidth','抽帧最大宽度','select',[640,768,1024]],
      ['dedupHashDistance','去重哈希距离','number',0,20], ['dedupHistCorr','去重直方图相关阈值','number',0.8,1,0.001],
    ]],
    ['Windows 画面识别', [
      ['visionBatchSize','每批识图帧数','number',1,8], ['visionConcurrency','识图并发','number',1,4],
      ['visionEffort','Codex 识图推理深度','select',[['low','低'],['medium','中']]],
      ['visionPrompt','识图提示词（最多 2,000 字符）','long'],
    ]],
  ];
  const settingsMessage = $('bilibili-settings-message'), settingsForm = $('bilibili-video-settings-form');
  const settingValues = new Map();
  function makeSettings() {
    const groupTarget = $('bilibili-video-setting-fields');
    for (const [title, definitions] of settingGroups) {
      const box = make('fieldset'), grid = make('div');
      grid.className = 'bilibili-settings-grid';
      box.append(make('legend', title), grid);
      for (const [key, heading, kind, min, max, step] of definitions) {
        const label = make('label', heading);
        const field = make(kind === 'select' ? 'select' : kind === 'long' || kind === 'keywords' ? 'textarea' : 'input');
        field.name = key;
        if (kind === 'check') field.type = 'checkbox';
        if (kind === 'select') {
          for (const option of min) {
            const [value, caption] = Array.isArray(option) ? option : [option, option];
            field.append(new Option(caption, value));
          }
        }
        if (kind === 'number') {
          Object.assign(field, {type:'number', min, max, step:step ?? 1, required:true});
          infoLine(label, min + '–' + max);
        }
        if (kind === 'long' || kind === 'keywords') {
          label.classList.add('bilibili-setting-wide');
          field.rows = kind === 'long' ? 6 : 3;
          if (kind === 'long') Object.assign(field, {maxLength:2000, required:true});
        }
        label.append(field);
        if (key === 'visionPrompt') label.append(button('恢复默认识图提示词', () => { field.value = defaultSettings.visionPrompt; }));
        grid.append(label);
        settingValues.set(key, {kind, field});
      }
      groupTarget.append(box);
    }
  }
  function fillSettings(settings) {
    for (const [key, {kind, field}] of settingValues) {
      if (kind === 'check') field.checked = settings[key];
      else field.value = kind === 'keywords' ? settings[key].join('\n') : settings[key];
    }
  }
  async function loadSettings() {
    try {
      const data = await api('bilibili/video-settings');
      defaultSettings = data.defaults;
      if (!settingValues.size) makeSettings();
      fillSettings(data.settings);
      $('bilibili-save-settings').disabled = false;
      $('bilibili-restore-settings').disabled = false;
      settingsMessage.textContent = '';
    } catch (err) { settingsMessage.textContent = videoError(err); }
  }
  async function saveSettings(payload) {
    const save = $('bilibili-save-settings');
    save.disabled = true;
    $('bilibili-restore-settings').disabled = true;
    try {
      const data = await api('bilibili/video-settings', payload);
      fillSettings(data.settings);
      settingsMessage.textContent = '视频与探索设置已保存。';
    } catch (err) { settingsMessage.textContent = videoError(err); }
    finally {
      save.disabled = false;
      $('bilibili-restore-settings').disabled = false;
    }
  }
  settingsForm.onsubmit = event => {
    event.preventDefault();
    const input = {};
    for (const [key, {kind, field}] of settingValues) {
      input[key] = kind === 'check' ? field.checked : kind === 'number' || typeof defaultSettings[key] === 'number' ? Number(field.value) :
        kind === 'keywords' ? field.value.split(/\r?\n/).map(value => value.trim()).filter(Boolean) : field.value;
    }
    void saveSettings(input);
  };
  $('bilibili-restore-settings').onclick = () => void saveSettings(defaultSettings);
  $('bilibili-follow-form').onsubmit = async event => {
    event.preventDefault();
    const data = Object.fromEntries(new FormData(event.currentTarget));
    await buttonAction('video-follow', {action:'follow', uid:data.uid, ...(data.name.trim() ? {name:data.name.trim()} : {}), reason:data.reason.trim()}, event.submitter);
  };
  $('bilibili-videos-refresh').onclick = () => void refreshVideos();
  $('bilibili-videos-more').onclick = () => { if (nextVideo != null) void refreshVideos(nextVideo); };
  $('bilibili-timeline-more').onclick = () => { if (currentVideo && nextLine != null) void showTimeline(currentVideo, nextLine); };
  $('bilibili-timeline-close').onclick = () => {
    timelineToken++;
    $('bilibili-timeline').hidden = true;
    $('bilibili-videos-refresh').focus();
  };
  function selectTab(which) {
    tab = which;
    clearTimeout(videoTimer);
    for (const control of tabs) {
      const selected = control.dataset.bilibiliTab === which;
      control.setAttribute('aria-pressed', String(selected));
      $(control.getAttribute('aria-controls')).hidden = !selected;
    }
    if (which === 'videos') void refreshVideos();
    if (which === 'settings') void loadSettings();
  }
  for (const control of tabs) control.onclick = () => selectTab(control.dataset.bilibiliTab);

  $('bilibili-button').onclick = () => {
    closeDrawers(false);
    if (!dialog.open) dialog.showModal();
    selectTab('account');
    if (publication?.status === 'accepted') acceptedUntil = Date.now() + 35_000;
    status.textContent = '正在读取账号状态…';
    void refresh();
    void refreshPublication();
  };
  $('bilibili-close').onclick = () => dialog.close();
  start.onclick = () => void refresh('start');
  check.onclick = () => void refresh('check');
  $('bilibili-publication-refresh').onclick = () => void refreshPublication();
  dialog.addEventListener('close', () => {
    clearTimeout(videoTimer);
    timelineToken++;
    request?.abort();
    request = undefined;
    clearTimeout(timer);
    clearImage();
    clearTimeout(receiptTimer);
    if (pointer?.dragged) sendGesture('pointer_up', pointer.start, undefined, pointer.requestId);
    pointer = undefined;
    clearPublicationImage();
  });
})();
