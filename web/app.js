let csrf='';
const fields=[['enabled','Автоматический сон','bool'],['cpu_power_mode_enabled','Переключать режим CPU по питанию','bool'],['cpu_governor_battery','На батарее','choice'],['cpu_governor_ac','От сети','choice'],['charge_control_enabled','Управлять зарядкой Lenovo (экспериментально)','bool'],['charge_upper_percent','Максимальный заряд аккумулятора, %','int'],['sleep_threshold','Порог сна, %','int'],['low_threshold','Экономный режим, %','int'],['critical_threshold','Критический заряд, %','int'],['normal_wake_minutes','Пробуждение, минут','int'],['low_wake_minutes','Редкое пробуждение, минут','int'],['check_seconds','Проверка, секунд','int'],['shutdown_timeout','Остановка гостей, секунд','int'],['force_stop_sleep','Принудительно останавливать гостей после тайм-аута','bool'],['force_stop_low','Принудительно останавливать гостей после тайм-аута','bool'],['manage_vms','Управлять VM','bool'],['minimum_restore_percent','Минимальный заряд для восстановления, %','int'],['critical_action','Критическое действие (poweroff/warn)','str'],['hdd_spindown_enabled','Останавливать HDD после остановки гостей','bool']];
const settingsGroups=[
  {title:'Режим процессора',description:'После отключения автоматического переключения текущий режим сохраняется.',keys:['cpu_power_mode_enabled','cpu_governor_battery','cpu_governor_ac']},
  {title:'Жёсткий диск',description:'Выберите один или несколько HDD. Диски будут размонтированы и остановлены после завершения работы контейнеров и VM.',keys:['hdd_spindown_enabled']},
  {title:'Управление зарядом аккумулятора',description:'Зарядка до указанного процента. Ниже лимита — Standard, при достижении — Long Life. Отключение управления возвращает Standard при наличии электросети.',keys:['charge_control_enabled','charge_upper_percent']},
  {title:'Управление отключением/включением сервера',description:'Настройки автоматического сна и восстановления гостей.',toggle:'enabled',sections:[
    {title:'Экономный режим',description:'Когда переходить в сон и через сколько минут просыпаться.',keys:['sleep_threshold','normal_wake_minutes','force_stop_sleep']},
    {title:'Критический режим',description:'Порог энергосбережения и увеличенный интервал сна.',keys:['low_threshold','low_wake_minutes','force_stop_low']},
    {title:'Остановка и восстановление контейнеров',description:'Проверка фактической остановки гостей перед сном обязательна.',keys:['shutdown_timeout','manage_vms','minimum_restore_percent']},
    {title:'Мониторинг питания',description:'Как часто проверять питание, пока сервер работает.',keys:['check_seconds']},
    {title:'Аварийная защита',description:'Отдельный критический порог и действие при почти разряженной батарее.',keys:['critical_threshold','critical_action']}
  ]}
];
let discoveredHdds=[];
let hddDiscoveryError='';
let authSettings=null;
function renderAuthSettings(data){
  authSettings=data;
  const root=el('auth-settings');root.replaceChildren();
  const section=document.createElement('details');section.className='settings-group';section.open=true;
  const summary=document.createElement('summary');summary.textContent='Авторизация (OIDC / SSO)';section.append(summary);
  const hint=document.createElement('p');hint.className='settings-hint';hint.textContent='Универсальный OpenID Connect. Для работы нужен HTTPS и PPM_PUBLIC_URL на сервере. Сначала настройте провайдера и проверьте вход, затем можно отключить пароль.';section.append(hint);
  function field(label,id,value,type='text'){
    const row=document.createElement('label');row.textContent=label;
    const inp=document.createElement('input');inp.id=id;inp.type=type;
    if(type==='checkbox')inp.checked=!!value;else inp.value=value||'';
    if(type==='text'||type==='password')inp.style.maxWidth='350px';
    row.append(inp);section.append(row);return inp;
  }
  const o=data.oidc||{};
  field('Включить OIDC','auth-oidc-enabled',o.enabled,'checkbox');
  field('Issuer URL','auth-issuer',o.issuer_url);
  field('Client ID','auth-client-id',o.client_id);
  field('Client Secret (оставьте пустым, чтобы не менять)','auth-secret','','password');
  field('Разрешённые subject (sub), через запятую; пусто = любой пользователь провайдера','auth-subjects',(o.allowed_subjects||[]).join(', '));
  const uri=document.createElement('p');uri.className='settings-hint';uri.textContent='Redirect URI: '+(data.redirect_uri||'Не задан (PPM_PUBLIC_URL)');section.append(uri);
  const local=field('Разрешить локальный логин и пароль','auth-local',data.local_login_enabled,'checkbox');
  const note=document.createElement('p');note.className='settings-hint';note.textContent='Отключение пароля возможно только из свежей OIDC-сессии после входа через SSO. Для восстановления потребуется консоль сервера.';section.append(note);
  const button=document.createElement('button');button.textContent='Сохранить настройки авторизации';button.type='button';
  button.onclick=async()=>{
    button.disabled=true;
    try{
      const config={oidc:{enabled:el('auth-oidc-enabled').checked,issuer_url:el('auth-issuer').value.trim(),client_id:el('auth-client-id').value.trim(),allowed_subjects:el('auth-subjects').value.split(',').map(x=>x.trim()).filter(Boolean)},local_login_enabled:local.checked};
      if(el('auth-secret').value)config.oidc.client_secret=el('auth-secret').value;
      await request('auth/config',config);
      el('message').textContent='Настройки авторизации сохранены';await refresh();
    }catch(e){el('message').textContent='Авторизация: '+e.message}finally{button.disabled=false}
  };
  section.append(button);root.append(section);
}

function renderTelegramSettings(config){
 const root=el('telegram-settings');root.replaceChildren();
 const section=document.createElement('details');section.className='settings-group';section.open=true;
 const heading=document.createElement('summary');heading.textContent='Telegram уведомления';section.append(heading);
 const hint=document.createElement('p');hint.className='settings-hint';hint.textContent='Создайте бота через @BotFather и узнайте Chat ID. Сообщения отправляются с хоста Proxmox при наличии интернета.';section.append(hint);
 const inputs={};
 for(const [key,label,type] of [['bot_token','Bot Token','password'],['chat_id','Chat ID','text'],['enabled','Включить уведомления','checkbox'],['ac_lost','Потеря питания','checkbox'],['ac_restored','Восстановление питания','checkbox'],['dns','Переключение DNS','checkbox'],['sleep','Сервер уходит в сон','checkbox'],['wake','Сервер проснулся','checkbox'],['fully_restored','Сервер полностью восстановлен','checkbox'],['weekly_report','Еженедельный отчёт','checkbox']]){
   const row=document.createElement('label');row.textContent=label;
   const inp=document.createElement('input');inp.type=type;
   if(type==='checkbox')inp.checked=config[key]===true;
   else {inp.value=key==='bot_token'?'':(config[key]||'');inp.placeholder=key==='bot_token'&&config.token_configured?'Токен сохранён':'';inp.style.maxWidth='360px'}
   row.append(inp);section.append(row);inputs[key]=inp;
 }
 const message=document.createElement('p');message.setAttribute('role','status');
 const save=document.createElement('button');save.type='button';save.textContent='Сохранить Telegram';
 save.onclick=async()=>{save.disabled=true;try{
   const payload={};for(const [key,inp] of Object.entries(inputs)){if(key==='bot_token'&&!inp.value)continue;payload[key]=inp.type==='checkbox'?inp.checked:inp.value.trim()}
   const result=await request('telegram/config',payload);inputs.bot_token.value='';inputs.bot_token.placeholder=result.token_configured?'Токен сохранён':'';message.textContent='Настройки сохранены';
 }catch(e){message.textContent='Ошибка: '+e.message}finally{save.disabled=false}};
 const test=document.createElement('button');test.type='button';test.textContent='Отправить тестовое сообщение';
 test.onclick=async()=>{test.disabled=true;try{await request('telegram/test',{});message.textContent='Тестовое сообщение отправлено'}catch(e){message.textContent='Ошибка отправки: '+e.message}finally{test.disabled=false}};
 section.append(save,test,message);root.append(section);
}

function renderRouterSettings(config){
  const root=el('router-settings');root.replaceChildren();
  const section=document.createElement('details');section.className='settings-group';section.open=true;
  const title=document.createElement('summary');title.textContent='Автоматическое переключение DNS';section.append(title);
  const hint=document.createElement('p');hint.className='settings-hint';
  hint.textContent='PPM меняет DNS, который роутер раздаёт через DHCP. Если автоматизация включена, PPM подождёт минимум 5 минут после подтверждения резервного профиля, прежде чем остановить гостей для сна или выключения. Обычный профиль возвращается после восстановления питания и доступности веб-контейнера.';
  section.append(hint);
  const controls={};
  function add(label,key,type='text',placeholder=''){
    const row=document.createElement('label');row.textContent=label;
    const inp=document.createElement('input');inp.type=type;inp.id='router-'+key;
    if(type==='checkbox')inp.checked=config[key]===true;
    else {inp.value=type==='password'?'':(config[key]||'');inp.placeholder=placeholder;inp.style.maxWidth='360px';}
    row.append(inp);section.append(row);controls[key]=inp;
  }
  add('Адрес роутера (HTTPS)','url','url','https://192.168.0.1/');
  add('Пароль администратора (пусто — оставить прежний)','password','password',config.password_configured?'Пароль уже сохранён':'Введите пароль');
  add('Обычный DNS: основной (AdGuard)','normal_primary','text','192.168.0.176');
  add('Обычный DNS: дополнительный (можно пустой)','normal_secondary');
  add('Резервный DNS: основной','backup_primary','text','94.140.14.59');
  add('Резервный DNS: дополнительный','backup_secondary','text','94.140.14.50');
  add('Включить автоматическое переключение DNS','enabled','checkbox');
  const timingLabel=document.createElement('label');
  timingLabel.textContent='Когда включать резервный DNS';
  const timing=document.createElement('select');
  timing.id='router-switch-timing';
  for(const [value,text] of [['power_loss','При потере питания'],['before_stop','Перед остановкой гостей']]){
   const option=document.createElement('option');
   option.value=value;option.textContent=text;timing.append(option);
  }
  timing.value=config.switch_timing||'power_loss';
  timingLabel.append(timing);section.append(timingLabel);
  controls.switch_timing=timing;
  const button=document.createElement('button');button.type='button';button.textContent='Сохранить настройки DNS';
  const message=document.createElement('p');message.setAttribute('role','status');message.className='settings-hint';
  button.onclick=async()=>{
    button.disabled=true;
    try{
      const payload={};
      for(const [key,inp] of Object.entries(controls)){
        if(key==='password'&&!inp.value)continue;
        payload[key]=inp.type==='checkbox'?inp.checked:inp.value.trim();
      }
      const result=await request('router/config',payload);
      message.textContent='Настройки сохранены. Проверьте подключение перед включением автоматизации.';
      controls.password.value='';
      controls.password.placeholder=result.password_configured?'Пароль уже сохранён':'Введите пароль';
    }catch(e){message.textContent='Ошибка сохранения: '+e.message}
    finally{button.disabled=false}
  };
  const test=document.createElement('button');test.type='button';test.textContent='Проверить подключение (без изменения DNS)';
  test.onclick=async()=>{test.disabled=true;try{const result=await request('router/test',{});message.textContent='Подключение успешно. DNS роутера: '+JSON.stringify(result.dns)}catch(e){message.textContent='Проверка: '+e.message}finally{test.disabled=false}};
  section.append(button,test,message);
  for(const [mode,title] of [['normal','Применить основной DNS'],['backup','Применить резервный DNS']]){
    const apply=document.createElement('button');apply.type='button';apply.textContent=title;section.append(apply);
    apply.onclick=async()=>{if(!confirm(title+'? Используются сохранённые настройки.'))return;const buttons=[...section.querySelectorAll('button')];buttons.forEach(b=>b.disabled=true);try{const result=await request('router/apply',{mode});message.textContent='DNS применён: '+JSON.stringify(result.dns)}catch(e){message.textContent=e.message}finally{buttons.forEach(b=>b.disabled=false)}};
  }
  root.append(section);

}

async function renderReleaseSettings() {
 const root = el('release-settings');
 root.replaceChildren();
 const heading = document.createElement('h3');
 heading.textContent = 'Обновление PPM';
 const status = document.createElement('p');
 status.setAttribute('role', 'status');
 const button = document.createElement('button');
 button.type = 'button';
 button.textContent = 'Начать обновление';
 button.disabled = true;
 root.append(heading, status, button);
 async function load() {
  const release = await request('release');
  const running = ['active', 'activating', 'deactivating'].includes(release.state);
  status.textContent = running ? 'Обновление выполняется' :
   release.state === 'failed' ? 'Обновление завершилось ошибкой. Проверьте журнал на хосте.' :
   release.enabled ? 'Обновление через веб-интерфейс доступно' : 'Обновление через веб-интерфейс отключено на хосте';
  button.disabled = running || !release.enabled;
 }
 button.onclick = async () => {
  button.disabled = true;
  try {
   await request('release', {});
   status.textContent = 'Обновление запущено. После перезапуска PPM обновите страницу.';
  } catch (error) {
   status.textContent = error.message;
   button.disabled = false;
  }
 };
 try { await load(); }
 catch (error) { status.textContent = error.message; }
}

let selectedHdds=[];
function renderGuestPriorities(cfg, root) {
 const section = document.createElement('fieldset');
 section.id='settings-guests';section.className='section-target';
 const title = document.createElement('legend');
 title.textContent = 'Приоритеты LXC и VM';
 const hint = document.createElement('p');
 hint.textContent = '0 — наивысший приоритет. Пустое поле использует стандартное значение 50.';
 section.append(title, hint);
 root.append(section);
 const priorities = {...cfg.guest_priorities};
 const guests = new Map((cfg.guest_inventory || []).map(guest => [guest.key, guest.name]));
 if (cfg.guest_inventory === null) {
  const error = document.createElement('p');
  error.textContent = 'Список гостей недоступен. Показаны сохранённые приоритеты.';
  section.append(error);
 }
 for (const key of Object.keys(priorities)) {
  if (!guests.has(key)) guests.set(key, '');
 }
 for (const [key, name] of guests) {
  const row = document.createElement('label');
  row.textContent = key.replace('ct:', 'LXC ').replace('vm:', 'VM ') + (name ? ' · ' + name : '');
  const input = document.createElement('input');
  input.type = 'number';
  input.min = '0';
  input.max = '100';
  input.step = '1';
  input.placeholder = '50';
  input.value = priorities[key] ?? '';
  input.dataset.guestPriority = key;
  row.append(input);
  section.append(row);
 }
 if (!guests.size && cfg.guest_inventory) {
  const empty = document.createElement('p');
  empty.textContent = 'Гости не найдены.';
  section.append(empty);
 }
}

function renderSettings(cfg){
  selectedHdds=(cfg.hdd_disks||[]).map(x=>({...x}));
  const root=el('settings');root.replaceChildren();el('storage-settings').replaceChildren();renderDisks();

  const definitions=new Map(fields.map(field=>[field[0],field]));
  function addFields(container,keys){
    for(const key of keys){
      const field=definitions.get(key);if(!field)continue;
      const [,label,type]=field;
      const row=document.createElement('label');row.textContent=label;
      const inp=document.createElement(type==='choice'?'select':'input');inp.id='cfg-'+key;
      if(type==='choice'){
        const cpuChoice = key.startsWith('cpu_governor_');
        const choices = cpuChoice
          ? [['powersave','Экономный (powersave)'],['schedutil','Сбалансированный (schedutil)'],['performance','Производительный (performance)']]
          : [['never','Не останавливать принудительно'],['low','При экономном пороге (15%)'],['sleep','При пороге сна (30%)']];
        for(const [value,title] of choices){
          const option=document.createElement('option');option.value=value;option.textContent=title;inp.append(option);
        }
        inp.value=cfg[key]??({cpu_governor_battery:'powersave',cpu_governor_ac:'schedutil'})[key]??'never';
      }else{
        inp.type=type==='bool'?'checkbox':type==='str'?'text':'number';
        if(type==='bool')inp.checked=cfg[key]===true;
        else inp.value=cfg[key]??'';
      }
      row.append(inp);container.append(row);
    }
  }
  for(const group of settingsGroups){
    const details=document.createElement('details');details.id='settings-'+(group.toggle||group.keys[0]);details.className='settings-group section-target';details.open=true;
    const summary=document.createElement('summary');summary.textContent=group.title;details.append(summary);
    const hint=document.createElement('p');hint.className='settings-hint';hint.textContent=group.description;details.append(hint);
    if(group.toggle){
      const toggleWrap=document.createElement('div');toggleWrap.className='settings-toggle';
      addFields(toggleWrap,[group.toggle]);details.append(toggleWrap);
      const body=document.createElement('div');body.className='settings-dependent';
      for(const section of group.sections){
        const nested=document.createElement('details');nested.className='settings-subgroup';nested.open=true;
        const heading=document.createElement('summary');heading.textContent=section.title;nested.append(heading);
        const help=document.createElement('p');help.className='settings-hint';help.textContent=section.description;nested.append(help);
        addFields(nested,section.keys);body.append(nested);
      }
      const toggle=toggleWrap.querySelector('input');
      const sync=()=>{body.hidden=!toggle.checked};
      toggle.addEventListener('change',sync);sync();details.append(body);
    }else if(group.title!=='Жёсткий диск')addFields(details,group.keys);
    if(group.title==='Жёсткий диск'){
      const heading=document.createElement('h3');heading.textContent='Выберите диски';details.append(heading);
      const count=document.createElement('p');count.setAttribute('aria-live','polite');
      const toggleArea=document.createElement('div');
      const warning=document.createElement('p');warning.setAttribute('role','alert');
      const toggle=document.createElement('input');toggle.type='checkbox';toggle.id='cfg-hdd_spindown_enabled';toggle.checked=cfg.hdd_spindown_enabled===true;
      const toggleLabel=document.createElement('label');toggleLabel.append(toggle,document.createTextNode(' Останавливать выбранные HDD автоматически'));
      const updateSelection=()=>{count.textContent='Выбрано дисков: '+selectedHdds.length;warning.textContent=toggle.checked&&!selectedHdds.length?'Выберите хотя бы один HDD, чтобы включить автоматическую остановку.':''};
      const list=document.createElement('div');
      const visibleHdds=[...discoveredHdds];
      for(const disk of selectedHdds){
        if(!visibleHdds.some(x=>x.device===disk.device&&x.mountpoint===disk.mountpoint))visibleHdds.push({...disk,unavailable:true});
      }
      for(const disk of visibleHdds){
        const line=document.createElement('label');
        const check=document.createElement('input');check.type='checkbox';
        check.checked=selectedHdds.some(x=>x.device===disk.device&&x.mountpoint===disk.mountpoint);
        check.onchange=()=>{selectedHdds=selectedHdds.filter(x=>!(x.device===disk.device&&x.mountpoint===disk.mountpoint));if(check.checked)selectedHdds.push({device:disk.device,mountpoint:disk.mountpoint});updateSelection()};
        line.append(check,document.createTextNode(' '+(disk.model||disk.device)+' · '+(disk.size?Math.round(disk.size/1e9)+' GB · ':'')+disk.mountpoint+(' · '+({mounted:'Смонтирован',unmounted:'Размонтирован',prepared:'Подготовлен ко сну (по записи PPM)',unavailable:'Недоступен',mount_mismatch:'Точка монтирования не подтверждена'}[disk.status]||(disk.unavailable?'Состояние не подтверждено':'Смонтирован')))));list.append(line);
      }
      if(!visibleHdds.length)list.textContent='Подходящие HDD не обнаружены';
      if(hddDiscoveryError){const note=document.createElement('p');note.textContent='Не удалось получить список HDD: '+hddDiscoveryError;list.append(note);}
      details.append(count,list);toggle.addEventListener('change',updateSelection);toggleArea.append(toggleLabel,warning);details.append(toggleArea);updateSelection();
      const btn=document.createElement('button');btn.type='button';btn.textContent='Принудительно запустить HDD и смонтировать';
      btn.onclick=async()=>{btn.disabled=true;try{await request('hdd/start',{});el('message').textContent='HDD запущен и смонтирован';await refresh()}catch(e){el('message').textContent='Ошибка запуска HDD: '+e.message}finally{btn.disabled=false}};
      details.append(btn);
    }
    (group.title==='Жёсткий диск'?el('storage-settings'):root).append(details);
  }
  renderGuestPriorities(cfg, root);
  queueSectionUpdate();
}
const el=id=>document.getElementById(id);
async function request(path,data){const r=await fetch('/api/'+path,{method:data===undefined?'GET':'POST',credentials:'same-origin',headers:data===undefined?{}:{'Content-Type':'application/json','X-CSRF-Token':csrf},body:data===undefined?undefined:JSON.stringify(data)});const j=await r.json();if(!r.ok||j.error)throw Error(j.error||'HTTP '+r.status);return j}
async function busy(id,fn){const btn=el(id);if(btn.disabled)return;const old=btn.textContent;btn.disabled=true;btn.replaceChildren();const spin=document.createElement('span');spin.className='spinner';spin.setAttribute('aria-hidden','true');btn.append(spin,document.createTextNode('Загрузка...'));try{return await fn()}finally{btn.disabled=false;btn.textContent=old}}
function duration(minutes){
  if(!Number.isFinite(minutes)||minutes<0)return 'Нет данных';
  const h=Math.floor(minutes/60),m=Math.round(minutes%60);
  return h? h+' ч '+m+' мин':m+' мин';
}
function renderInfo(status){
  const root=el('status');destroyCanvasCharts(root);root.replaceChildren();
  const end = Date.now();
  overviewChartDomain = {min:end - Number(el('telemetry-range').value) * 86400000,max:end};
  const info=status.battery_info||{}, charge=status.charge_control||{};
  const cards=document.createElement('div');cards.className='info-grid';
  function card(label,value,note){
    const c=document.createElement('div');c.className='info-card';
    const title=document.createElement('div');title.className='caption';title.textContent=label;
    const metric=document.createElement('div');metric.className='metric';metric.textContent=value;
    const detail=document.createElement('div');detail.className='caption';detail.textContent=note;
    c.append(title,metric,detail);cards.append(c);
  }
  card('Электросеть',status.ac_online?'Подключена':'Отключена',status.ac_online?'Питание от сети':'Питание от аккумулятора');
  card('Аккумулятор',status.battery_percent+'%',({Charging:'Заряжается',Discharging:'Разряжается',Full:'Полный заряд','Not charging':'Не заряжается'})[info.status]||info.status||'Статус неизвестен');
  const time=info.status==='Discharging'?info.time_remaining_minutes:info.status==='Charging'?info.time_to_target_minutes:null;
  card(info.status==='Discharging'?'Осталось работать':info.status==='Charging'?'До '+(info.target_percent??100)+'%':'Прогноз времени',duration(time),time===null?'Недостаточно данных':'При текущей скорости, приблизительно');
  card('Мощность аккумулятора',info.power_w!=null?Number(info.power_w).toLocaleString('ru-RU',{maximumFractionDigits:2})+' Вт':'Нет данных',info.status==='Discharging'?'Расход от батареи':info.status==='Charging'?'Мощность зарядки':'Не измеряет расход из розетки');
  card('Работающие гости',(status.running_containers||[]).length+' LXC / '+(status.running_vms||[]).length+' VM','Восстановление: '+(status.saved_state?'ожидается':'не требуется'));
  renderTelemetry(root,status);
  root.append(cards);
  const track=document.createElement('div');track.className='battery-track';
  const fill=document.createElement('div');fill.className='battery-fill';fill.style.width=Math.max(0,Math.min(100,Number(status.battery_percent)||0))+'%';
  track.append(fill);root.append(track);
  const details=document.createElement('div');details.className='system-status section-target';details.id='overview-system';
  const heading=document.createElement('h3');heading.textContent='Состояние системы';details.append(heading);
  function statusRow(label,value,active){
    const row=document.createElement('div');row.className='system-status-row';
    const name=document.createElement('span');name.className='system-status-label';name.textContent=label;
    const state=document.createElement('span');state.className='system-status-value';
    if(active!==null){state.classList.add('system-status-indicator');state.classList.add(active?'is-active':'is-inactive')}
    state.textContent=value;row.append(name,state);details.append(row);
  }
  const mode=charge.supported?(charge.mode===1?'Long Life':charge.mode===0?'Standard':'Неизвестен'):'Не поддерживается';
  statusRow('Conservation Mode',mode,charge.supported?charge.mode===1:null);
  const governors = Object.entries(status.cpu_governors || {});
  const activeGovernors = new Set(governors.map(([, governor]) => governor));
  const cpuMode = !governors.length ? 'Нет данных' : activeGovernors.size === 1
    ? (governors[0][1] || 'Не удалось прочитать')
    : governors.map(([policy, governor]) => policy + ' · ' + (governor || 'неизвестно')).join(', ');
  statusRow('Текущий режим CPU', cpuMode, null);
  const frequency = status.cpu_frequency;
  const mhz = value => Math.round(value).toLocaleString('ru-RU') + ' МГц';
  const frequencyText = frequency ? mhz(frequency.average_mhz) + (frequency.min_mhz === frequency.max_mhz
    ? '' : ' · диапазон ' + mhz(frequency.min_mhz) + ' – ' + mhz(frequency.max_mhz)) : 'Нет данных';
  statusRow('Текущая частота CPU', frequencyText, null);
  statusRow('Управление зарядкой',charge.enabled?'Включено':'Выключено',Boolean(charge.enabled));
  statusRow('Автоматический сон',status.enabled?'Включён':'Выключен',Boolean(status.enabled));
  const lxc=Array.isArray(status.running_containers)?status.running_containers:[];
  const vms=Array.isArray(status.running_vms)?status.running_vms:[];
  function guestRow(label,ids){
    const wrap=document.createElement('div');wrap.className='system-guests';
    const header=document.createElement('div');header.className='system-status-row';
    const name=document.createElement('span');name.className='system-status-label';name.textContent=label;
    const count=document.createElement('span');count.className='system-status-value';count.textContent=ids.length+' '+(label==='LXC'?'контейнеров':'VM');
    header.append(name,count);wrap.append(header);
    const chips=document.createElement('div');chips.className='guest-chips';
    if(!ids.length){const empty=document.createElement('span');empty.className='system-status-label';empty.textContent='Нет работающих';chips.append(empty)}
    for(const id of ids){const chip=document.createElement('span');chip.className='guest-chip';chip.textContent=String(id);chips.append(chip)}
    wrap.append(chips);details.append(wrap);
  }
  guestRow('LXC',lxc);
  if(vms.length)guestRow('Виртуальные машины',vms);
  if(status.saved_state)statusRow('Восстановление гостей','Ожидается',null);
  root.append(details);
  enableChartControls(root);
  if (canvasCharts.has(root)) window.echarts.connect(overviewChartGroup);
  queueSectionUpdate();
}
let logLimit=100;
function renderHistory(data){
  logLimit=100;
  const root=el('history');root.replaceChildren();
  const events=(data.events||[]).slice().reverse();
  if(!events.length){root.textContent='За выбранную дату событий нет';return}
  const titles={AC_LOST:'Электричество отключено',AC_RESTORED:'Электричество восстановлено',
    BATTERY_STATUS:'Изменение состояния зарядки',CONSERVATION_CHANGED:'Режим аккумулятора изменён',
    BATTERY_THRESHOLD:'Достигнут порог заряда',SLEEP_STARTED:'Сервер переходит в сон',
    SERVER_WOKE:'Сервер проснулся',SLEEP_FAILED:'Сон не состоялся',GUESTS_RESTORED:'Контейнеры восстановлены',
    ROUTER_DNS_APPLIED:'DNS роутера переключён',ROUTER_DNS_FAILED:'Ошибка переключения DNS'};
  const statuses={Charging:'Заряжается',Discharging:'Разряжается',Full:'Полный заряд','Not charging':'Не заряжается'};
  for(const event of events){
    const item=document.createElement('div');item.className='history-item';
    const kind=event.type+' '+(event.reason||'');
    item.dataset.component=event.component||(/ROUTER|DNS/i.test(kind)?'dns':/HDD/i.test(kind)?'hdd':/GUEST|LXC|VM/i.test(kind)?'guests':/AC_|BATTERY|CONSERVATION|SLEEP|WOKE|AC=/i.test(kind)?'power':'system');
    item.dataset.level=event.level||(event.error||/FAILED|ERROR/.test(event.type)?'ERROR':/THRESHOLD/.test(event.type)?'WARN':'INFO');
    const time=document.createElement('div');time.className='history-time';
    time.textContent=new Date(event.timestamp_ms).toLocaleTimeString('ru-RU');
    const title=document.createElement('strong');title.textContent=titles[event.type]||event.type;
    const reason=document.createElement('div');reason.className='history-reason';
    const parts=[];
    if(event.reason)parts.push(event.reason);
    if(event.status)parts.push(statuses[event.status]||event.status);
    if(event.battery_percent!=null)parts.push('Заряд: '+event.battery_percent+'%');
    if(event.duration_minutes!=null)parts.push('Сон: '+event.duration_minutes+' мин');
    if(event.mode!=null)parts.push('Conservation Mode: '+(event.mode===1?'Long Life':'Standard'));
    if(event.dns_mode)parts.push('Профиль: '+(event.dns_mode==='backup'?'резервный':'основной'));
    if(event.error)parts.push('Ошибка: '+event.error);
    reason.textContent=parts.join(' · ');
    const meta=document.createElement('small');meta.textContent=item.dataset.component.toUpperCase()+' · '+item.dataset.level;item.append(time,meta,title,reason);root.append(item);
  }
  filterHistory();
}
function localHistoryDate(){
  const d=new Date();
  return [d.getFullYear(),String(d.getMonth()+1).padStart(2,'0'),String(d.getDate()).padStart(2,'0')].join('-');
}
let historyRequestId=0;
async function loadHistory(){
  const date=el('history-date').value;
  if(!date)return;
  const id=++historyRequestId;
  el('history').textContent='Загрузка событий...';
  try{
    const result=await request('history/date',{date});
    if(id===historyRequestId)renderHistory(result);
  }catch(e){
    if(id===historyRequestId)el('history').textContent='Не удалось загрузить историю: '+e.message;
  }
}
el('history-date').max=localHistoryDate();
el('history-date').value=localHistoryDate();
el('history-date').addEventListener('change',loadHistory);
el('history-today').onclick=()=>{el('history-date').value=localHistoryDate();loadHistory()};
const tabs=['overview','history','settings','network','notifications','security','storage'];
const compactNavigation = window.matchMedia('(max-width: 800px)');
let activePanel = 'overview';
function placePanelSections(){
 const menu=el('panel-subnav');
 const button=el('tab-'+activePanel);
 if(compactNavigation.matches) button.parentElement.after(menu);
 else button.after(menu);
}
compactNavigation.addEventListener('change',placePanelSections);
const sectionLinks = {
 overview:[['overview-power','Заряд и питание'],['overview-charts','Графики питания'],
  ['overview-outages','Отключения сети'],['overview-sleep','Сон и восстановление'],
  ['overview-hardware','Оборудование'],['overview-system','Состояние системы']],
 settings:[['settings-cpu_power_mode_enabled','Режим процессора'],['settings-charge_control_enabled','Управление зарядом'],
  ['settings-enabled','Сон и выключение'],['settings-guests','Приоритеты LXC и VM'],['release-settings','Обновление PPM']],
 network:[['router-settings','Переключение DNS']],
 storage:[['storage-smart','Диагностика SMART'],['settings-hdd_spindown_enabled','Остановка HDD']]
};
let sectionUpdateQueued=false;

function markPanelSection(id){
 const menu=el('panel-subnav');
 const links=Array.from(menu.children);
 const selected=links.find(link=>link.dataset.section===id);
 if(!selected || selected.getAttribute('aria-current')==='location')return;
 for(const link of links)link.removeAttribute('aria-current');
 selected.setAttribute('aria-current','location');
 const container=compactNavigation.matches?menu:menu.closest('.sidebar');
 if(!container)return;
 const item=selected.getBoundingClientRect(), bounds=container.getBoundingClientRect();
 if(compactNavigation.matches){
  if(item.left<bounds.left)container.scrollLeft+=item.left-bounds.left;
  else if(item.right>bounds.right)container.scrollLeft+=item.right-bounds.right;
 }else{
  if(item.top<bounds.top)container.scrollTop+=item.top-bounds.top;
  else if(item.bottom>bounds.bottom)container.scrollTop+=item.bottom-bounds.bottom;
 }
}

function queueSectionUpdate(){
 if(sectionUpdateQueued)return;
 sectionUpdateQueued=true;
 requestAnimationFrame(()=>{
  sectionUpdateQueued=false;
  if(el('dashboard').hidden)return;
  const sections=(sectionLinks[activePanel]||[]).map(([id])=>el(id)).filter(Boolean);
  if(!sections.length)return;
  let current=sections[0];
  for(const section of sections){
   if(section.getBoundingClientRect().top<=64)current=section;
  }
  if(window.scrollY>0 && window.scrollY+window.innerHeight>=document.documentElement.scrollHeight-2){
   const last=sections.at(-1);
   if(last.getBoundingClientRect().top<window.innerHeight)current=last;
  }
  markPanelSection(current.id);
 });
}

window.addEventListener('scroll',queueSectionUpdate,{passive:true});
window.addEventListener('resize',queueSectionUpdate);

function showPanelSections(tab) {
 activePanel=tab;
 placePanelSections();
 const menu=el('panel-subnav');
 menu.replaceChildren();
 const links=sectionLinks[tab]||[];
 menu.hidden=!links.length;
 for(const [id,title] of links){
  const link=document.createElement('a');
  link.href='#'+id;
  link.dataset.section=id;
  link.textContent=title;
  link.onclick=event=>{
   event.preventDefault();
   const section=el(id);
   if(!section)return;
   if(section.tagName==='DETAILS')section.open=true;
   markPanelSection(id);
   section.scrollIntoView({block:'start'});
  };
  menu.append(link);
 }
 queueSectionUpdate();
}

function overviewSection(root,id,title){
 const section=document.createElement('section');
 section.id=id;section.className='overview-section section-target';
 const heading=document.createElement('h3');
 heading.textContent=title;heading.id=id+'-heading';
 section.setAttribute('aria-labelledby',heading.id);
 section.append(heading);root.append(section);
 return section;
}

function selectTab(name,focus=false){
  if(!tabs.includes(name))return;
  for(const tab of tabs){
    const active=tab===name;
    const button=el('tab-'+tab);
    if(active)button.setAttribute('aria-current','page');
    else button.removeAttribute('aria-current');
    el('panel-'+tab).hidden=!active;
  }
  showPanelSections(name);
  if(focus)el('tab-'+name).focus();
}
for(const [i,name] of tabs.entries()){
  el('tab-'+name).addEventListener('click',()=>selectTab(name));
  el('tab-'+name).addEventListener('keydown',event=>{
    const next=(event.key==='ArrowRight'||event.key==='ArrowDown')?tabs[(i+1)%tabs.length]:
      (event.key==='ArrowLeft'||event.key==='ArrowUp')?tabs[(i+tabs.length-1)%tabs.length]:
      event.key==='Home'?tabs[0]:event.key==='End'?tabs[tabs.length-1]:null;
    if(next){event.preventDefault();selectTab(next,true)}
  });
}
function showLogin(show){el('login-panel').hidden=!show;el('dashboard').hidden=show}
async function checkSession(){try{const s=await request('session');csrf=s.csrf||'';showLogin(!s.authenticated);el('oidc-login').hidden=!s.oidc_enabled;el('username').parentElement.hidden=!s.local_login_enabled;el('password').parentElement.hidden=!s.local_login_enabled;el('login').hidden=!s.local_login_enabled;if(s.authenticated)await refresh()}catch(e){showLogin(true);el('login-error').textContent=e.message}}
async function refresh(){el('status').textContent='Загрузка состояния...';try{const [status,cfg,history,disks,auth,router,telegram]=await Promise.all([request('status'),request('config'),request('history/date',{date:el('history-date').value}).catch(e=>({error:e.message})),request('hdd/disks').catch(e=>({disks:[],error:e.message})),request('auth/config'),request('router/config').catch(e=>({error:e.message})),request('telegram/config').catch(e=>({error:e.message}))]);discoveredHdds=disks.disks||[];hddDiscoveryError=disks.error||'';renderInfo(status);markUpdated();loadTelemetry();renderSettings(cfg);renderReleaseSettings();renderAuthSettings(auth);if(telegram.error)el('telegram-settings').textContent='Telegram недоступен: '+telegram.error;else renderTelegramSettings(telegram);if(router.error)el('router-settings').textContent='Настройки DNS недоступны: '+router.error;else renderRouterSettings(router);if(history.error)el('history').textContent='Не удалось загрузить историю: '+history.error;else renderHistory(history)}catch(e){el('status').textContent='Не удалось загрузить состояние';el('message').textContent=e.message;if(e.message.includes('Authentication'))showLogin(true)}}
el('oidc-login').onclick=()=>{window.location.assign('/auth/oidc/start')};
el('login').onclick=()=>busy('login',async()=>{try{const r=await request('login',{username:el('username').value,password:el('password').value});csrf=r.csrf;el('password').value='';el('login-error').textContent='';showLogin(false);await refresh()}catch(e){el('login-error').textContent=e.message}});
el('logout').onclick=()=>busy('logout',async()=>{try{await request('logout',{})}finally{csrf='';showLogin(true)}});
el('refresh').onclick=()=>busy('refresh',refresh);
el('save').onclick=()=>busy('save',async()=>{const payload={};for(const [key,,type] of fields){const inp=el('cfg-'+key);if(!inp){el('message').textContent='Сначала войдите';return}payload[key]=type==='bool'?inp.checked:(type==='str'||type==='choice')?inp.value:Number(inp.value)}payload.guest_priorities={};for(const input of el('settings').querySelectorAll('[data-guest-priority]')){if(!input.reportValidity())return;if(input.value!=='')payload.guest_priorities[input.dataset.guestPriority]=input.valueAsNumber}payload.hdd_disks=selectedHdds;if(payload.hdd_spindown_enabled&&!selectedHdds.length){el('message').textContent='Выберите хотя бы один HDD для автоматической остановки';selectTab('settings');return}try{await request('config',payload);el('message').textContent='Настройки сохранены';await refresh()}catch(e){el('message').textContent=e.message}});

const themeButton=el('theme-toggle');
if(themeButton){
 const media=window.matchMedia('(prefers-color-scheme: light)');
 let preference='system';
 try{const saved=localStorage.getItem('ppm-theme');if(['system','light','dark'].includes(saved))preference=saved}catch{}
 function applyTheme(){document.documentElement.dataset.theme=preference==='system'?(media.matches?'light':'dark'):preference;themeButton.textContent='Тема: '+({system:'Системная',light:'Светлая',dark:'Тёмная'})[preference];themeButton.setAttribute('aria-label',themeButton.textContent+'; переключить тему')}
 themeButton.onclick=()=>{preference=({system:'light',light:'dark',dark:'system'})[preference];try{localStorage.setItem('ppm-theme',preference)}catch{}applyTheme()};
 media.addEventListener('change',applyTheme);applyTheme();
}
function markUpdated(){const node=el('live-update');if(node)node.textContent='Обновлено '+new Date().toLocaleTimeString('ru-RU')}
let statusPolling=false;
setInterval(async()=>{
 if(statusPolling||document.hidden||el('dashboard').hidden||el('panel-overview').hidden||el('refresh').disabled)return;
 statusPolling=true;
 try{const status=await request('status');if(!el('dashboard').hidden){renderInfo(status);markUpdated()}}
 catch(e){if(!el('dashboard').hidden)el('live-update').textContent='Нет свежих данных: '+e.message}
 finally{statusPolling=false}
},15000);
el('history-filter')?.addEventListener('input',filterHistory);
function filterHistory(){const q=(el('history-filter')?.value||'').trim().toLocaleLowerCase(),c=el('log-component').value,l=el('log-level').value;let count=0;for(const item of el('history').querySelectorAll('.history-item')){const match=(c==='all'||item.dataset.component===c)&&(l==='all'||item.dataset.level===l)&&item.textContent.toLocaleLowerCase().includes(q);item.hidden=!match||++count>logLimit}el('log-more').hidden=count<=logLimit}
for(const id of ['log-component','log-level'])el(id).onchange=()=>{logLimit=100;filterHistory()};
el('log-more').onclick=()=>{logLimit+=100;filterHistory()};
el('log-clear').onclick=async()=>{if(!confirm('Удалить журналы Web UI? История агента останется.'))return;try{await request('logs/clear',{});await loadHistory()}catch(e){el('message').textContent=e.message}};
el('log-export').onclick=()=>{const lines=[...el('history').querySelectorAll('.history-item')].filter(x=>!x.hidden).map(x=>x.innerText);const url=URL.createObjectURL(new Blob([lines.join('\n\n')],{type:'text/plain;charset=utf-8'}));const a=document.createElement('a');a.href=url;a.download='ppm-'+el('history-date').value+'.txt';a.click();setTimeout(()=>URL.revokeObjectURL(url),1000)};
el('password').addEventListener('keydown',e=>{if(e.key==='Enter'&&!el('login').hidden)el('login').click()});
function renderDisks(){
 const root=el('storage-status');root.replaceChildren();
 if(hddDiscoveryError){root.textContent=hddDiscoveryError;return}
 if(!discoveredHdds.length){root.textContent='Подходящие HDD не обнаружены';return}
 for(const disk of discoveredHdds){
  const card=document.createElement('div');card.className='disk-card';
  const name=document.createElement('strong');name.textContent=disk.model||disk.device;
  const detail=document.createElement('p');detail.textContent=[disk.device,disk.mountpoint,disk.size?Math.round(disk.size/1e9)+' GB':''].filter(Boolean).join(' · ');
  const state=document.createElement('span');state.className=disk.status==='mounted'?'state-good':'state-warn';state.textContent=({mounted:'● Смонтирован',unmounted:'● Размонтирован',prepared:'● Подготовлен ко сну',unavailable:'● Недоступен',mount_mismatch:'● Точка монтирования не подтверждена'})[disk.status]||'Состояние не подтверждено';
  card.append(name,detail,state);root.append(card);
 }
}
let smartHistory = []; let smartctlAvailable = null; let batteryUsage = null;
function renderSmart() {
 const root = el('storage-smart');
 destroyCanvasCharts(root);
 root.replaceChildren();
 const add = (parent, tag, value) => {
  const node = document.createElement(tag);
  node.textContent = value;
  parent.append(node);
  return node;
 };
 add(root, 'h3', 'Диагностика SMART');
 add(root, 'p', 'Опрос раз в 24 часа при питании от сети. Спящие HDD пропускаются.');
 if (smartctlAvailable === false) {
  add(root, 'p', 'На хосте Proxmox не найден smartctl. Для сбора SMART установите пакет smartmontools.');
 }
 if (telemetryError || !smartHistory.length) {
  add(root, 'p', telemetryError ? 'История SMART недоступна' : 'Нет данных SMART за выбранный период');
  return;
 }
 const disks = new Map();
 for (const sample of smartHistory) {
  const key = sample.identity || sample.device;
  if (!disks.has(key)) disks.set(key, []);
  disks.get(key).push(sample);
 }
 for (const samples of disks.values()) {
  samples.sort((a, b) => a.t - b.t);
  const latest = samples.at(-1);
  const card = add(root, 'div', '');
  card.className = 'disk-card';
  add(card, 'strong', latest.device);
  const status = latest.passed === 1 ? 'Общая проверка SMART пройдена' : latest.passed === 0 ? 'SMART сообщает об ошибке' : 'Статус неизвестен';
  const health = add(card, 'p', status);
  health.className = latest.passed === 1 ? 'state-good' : 'state-warn';
  add(card, 'small', 'Последний опрос · ' + new Date(latest.t * 1000).toLocaleString('ru-RU'));
  const points = samples.filter(sample => !sample.outside_range && Number.isFinite(sample.temperature));
  const reading = samples.findLast(sample => Number.isFinite(sample.temperature));
  add(card, 'p', reading ? reading.temperature + ' °C · ' + new Date(reading.t * 1000).toLocaleString('ru-RU') : 'Нет данных о температуре');
  const metrics = [
   ['reallocated', 'Переназначенные секторы', '', false],
   ['pending', 'Секторы в ожидании переназначения', '', true],
   ['uncorrectable', 'Неисправимые секторы', '', true],
   ['crc_errors', 'Ошибки интерфейса CRC', '', false],
   ['percentage_used', 'Использовано ресурса NVMe', '%', false],
   ['available_spare', 'Резерв NVMe', '%', false],
   ['media_errors', 'Ошибки носителя NVMe', '', true],
   ['critical_warning', 'Код критического предупреждения NVMe', '', true],
  ];
  const details = latest.indicators || {};
  const available = metrics.filter(([key]) => Number.isFinite(details[key]));
  if (available.length) {
   const list = add(card, 'ul', '');
   for (const [key, label, unit, warn] of available) {
    const value = details[key];
    const item = add(list, 'li', label + ' · ' + value.toLocaleString('ru-RU') + unit);
    if (warn && value > 0) item.className = 'state-warn';
   }
  } else {
   add(card, 'p', 'Подробные показатели SMART недоступны');
  }
  if (!points.length) continue;
  if (renderCanvasChart(card, 'Температура ' + latest.device, points.map(point=>({...point,t:point.t*1000})),
   [{key:'temperature',label:'Температура',unit:' °C'}])) continue;
  const chart = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  chart.setAttribute('viewBox', '0 0 600 120');
  chart.setAttribute('width', '100%');
  chart.setAttribute('role', 'img');
  chart.setAttribute('aria-label', 'История температуры ' + latest.device);
  const minimum = Math.min(...points.map(sample => sample.temperature)) - 1;
  const maximum = Math.max(...points.map(sample => sample.temperature)) + 1;
  const start = samples[0].t;
  const duration = Math.max(1, latest.t - start);
  for (const sample of points) {
   const dot = document.createElementNS(chart.namespaceURI, 'circle');
   dot.setAttribute('cx', 10 + 580 * (sample.t - start) / duration);
   dot.setAttribute('cy', 110 - 100 * (sample.temperature - minimum) / (maximum - minimum));
   dot.setAttribute('r', 3);
   dot.setAttribute('fill', 'var(--accent)');
   const title = document.createElementNS(chart.namespaceURI, 'title');
   title.textContent = sample.temperature + ' °C · ' + new Date(sample.t * 1000).toLocaleString('ru-RU');
   dot.append(title);
   chart.append(dot);
  }
  card.append(chart);
 }
 enableChartControls(root);
 queueSectionUpdate();
}
let telemetry=[];let latestOutage=null;let outageHistory=[];let latestStatus=null;let telemetryError='';let telemetryRequest=0;
async function loadTelemetry(){const id=++telemetryRequest;try{const result=await request('telemetry',{days:Number(el('telemetry-range').value)});if(id!==telemetryRequest)return;telemetry=result.samples||[];gridIntervals=result.grid_intervals||[];gridTransitions=result.grid_transitions||0;sleepCycles=result.sleep_cycles||[];healthHistory=result.health||[];coreHistory=result.cores||[];recoveryHistory=result.recovery||[];smartHistory=result.smart||[];smartctlAvailable=result.smartctl_available??null;batteryUsage=result.battery_usage||null;latestOutage=result.outage||null;outageHistory=result.outages||[];telemetryError=''}catch(e){if(id!==telemetryRequest)return;telemetry=[];gridIntervals=[];gridTransitions=0;sleepCycles=[];healthHistory=[];coreHistory=[];recoveryHistory=[];smartHistory=[];smartctlAvailable=null;batteryUsage=null;latestOutage=null;outageHistory=[];telemetryError=e.message}renderSmart();if(latestStatus&&!el('dashboard').hidden)renderInfo(latestStatus)}
el('telemetry-range').onchange=loadTelemetry;
let gridIntervals=[],gridTransitions=0,sleepCycles=[];
let healthHistory=[],coreHistory=[],recoveryHistory=[];
function renderGridTimeline(root,range){
 const panel=document.createElement('div');panel.className='chart-panel';root.append(panel);
 const h=document.createElement('h3');h.textContent='Доступность электросети';panel.append(h);
 const end=Date.now(),start=end-range*86400000,total=end-start;
 let on=0,off=0;
 const ns='http://www.w3.org/2000/svg',svg=document.createElementNS(ns,'svg');svg.setAttribute('viewBox','0 0 800 75');svg.setAttribute('role','img');svg.setAttribute('aria-label','История доступности электросети');
 const add=(tag,attrs,parent=svg)=>{const n=document.createElementNS(ns,tag);for(const [k,v] of Object.entries(attrs))n.setAttribute(k,v);parent.append(n);return n};
 add('rect',{x:10,y:10,width:780,height:30,rx:4,fill:'#9299a3'});
 for(const [a,b,state] of gridIntervals){const left=Math.max(start,a),right=Math.min(end,b);if(right<=left||state==null)continue;const duration=right-left;if(state===1)on+=duration;else off+=duration;const rect=add('rect',{x:10+780*(left-start)/total,y:10,width:780*duration/total,height:30,fill:state===1?'#26966b':'#dc6666'});add('title',{},rect).textContent=(state===1?'Есть сеть':'Нет сети')+' · '+new Date(left).toLocaleString('ru-RU')+' — '+new Date(right).toLocaleString('ru-RU')}
 for(let i=0;i<=4;i++)add('text',{x:10+780*i/4,y:60,'text-anchor':i===0?'start':i===4?'end':'middle',fill:'var(--muted)','font-size':11}).textContent=new Date(start+total*i/4).toLocaleString('ru-RU',{day:'2-digit',month:'2-digit',hour:'2-digit',minute:'2-digit'});
 const fmt=ms=>{const m=Math.round(ms/60000);return Math.floor(m/60)+' ч '+m%60+' мин'};
 const stats=document.createElement('p');stats.textContent='Есть сеть: '+fmt(on)+' · Нет сети: '+fmt(off)+' · Нет данных: '+fmt(Math.max(0,total-on-off))+' · Доступность по известным данным: '+(on+off?(100*on/(on+off)).toFixed(1)+'%':'—')+' · Зафиксировано отключений: '+gridTransitions;panel.append(stats);
 const history = new Map([[start,{t:start,state:2}],[end,{t:end,state:2}]]);
 for(const [a,b,state] of gridIntervals){
  const left=Math.max(start,a),right=Math.min(end,b);
  if(right<=left||state==null)continue;
  history.set(right,{t:right,state:2});
  history.set(left,{t:left,state});
 }
 const gridSeries=[{key:'state',label:'Питание от розетки',unit:'',step:'end'}];
 if(!renderCanvasChart(panel,'Доступность электросети',[...history.values()].sort((a,b)=>a.t-b.t),
  gridSeries,{stateLabels:['Нет сети','Есть сеть','Нет данных']})){
  panel.append(svg);
  const legend=document.createElement('p');legend.className='settings-hint';legend.textContent='Зелёный — сеть есть · Красный — сеть отсутствует · Серый — нет данных или переход между измерениями';panel.append(legend);
 }
}
function renderSleepAnalytics(root){
 const panel=document.createElement('div');panel.className='chart-panel';root.append(panel);
 const add=(parent,tag,value)=>{const n=document.createElement(tag);n.textContent=value;parent.append(n);return n};
 add(panel,'h3','Аналитика энергосбережения');
 if(!sleepCycles.length){add(panel,'p','Данные появятся после первого завершённого цикла автоматического сна.');return}
 const valid=sleepCycles.filter(c=>c.ac===0&&c.elapsed>=60&&Number.isFinite(c.before_p)&&Number.isFinite(c.after_p)&&c.before_p>=c.after_p);
 const seconds=valid.reduce((s,c)=>s+c.elapsed,0),loss=valid.reduce((s,c)=>s+c.before_p-c.after_p,0);
 const fmt=s=>{const m=Math.round(s/60);return Math.floor(m/60)+' ч '+m%60+' мин'};
 add(panel,'p','Циклов: '+sleepCycles.length+' · Время циклов: '+fmt(sleepCycles.reduce((s,c)=>s+c.elapsed,0))+' · Средняя потеря: '+(seconds?(loss*3600/seconds).toFixed(2)+' п.п./ч':'—'));
 add(panel,'small','Повторный замер включает первые секунды после пробуждения. Расход между снами считается от этого замера до следующего засыпания, если в журнале за этот интервал питание от розетки не отмечено.');
 const ns='http://www.w3.org/2000/svg',svg=document.createElementNS(ns,'svg');svg.setAttribute('viewBox','0 0 800 180');svg.setAttribute('role','img');svg.setAttribute('aria-label','Заряд перед сном и после пробуждения');
 const shape=(tag,attrs,parent=svg)=>{const n=document.createElementNS(ns,tag);for(const [k,v] of Object.entries(attrs))n.setAttribute(k,v);parent.append(n);return n};
 const start=sleepCycles[0].t,end=sleepCycles.at(-1).wake,px=t=>45+745*(t-start)/Math.max(1,end-start),py=p=>150-1.4*p;
 for(let p=0;p<=100;p+=25){shape('line',{x1:45,x2:790,y1:py(p),y2:py(p),stroke:'var(--border)'});shape('text',{x:0,y:py(p)+4,fill:'var(--muted)','font-size':11}).textContent=p+'%'}
 for(const c of sleepCycles){if(!Number.isFinite(c.before_p)||!Number.isFinite(c.after_p))continue;shape('line',{x1:px(c.t),x2:px(c.wake),y1:py(c.before_p),y2:py(c.after_p),stroke:'var(--accent)','stroke-width':2});for(const [t,p,color,label] of [[c.t,c.before_p,'#d99b40','До сна'],[c.wake,c.after_p,'#26966b','После сна']]){const dot=shape('circle',{cx:px(t),cy:py(p),r:4,fill:color});shape('title',{},dot).textContent=label+': '+p+'% · '+new Date(t*1000).toLocaleString('ru-RU')}}
 const sleepPoints=sleepCycles.flatMap(c=>[
  {t:c.t*1000,before:c.before_p},
  {t:c.wake*1000,after:c.immediate_p??c.after_p},
  ...(Number.isFinite(c.settled_p)&&Number.isFinite(c.settled_at)?[{t:c.settled_at*1000,settled:c.settled_p}]:[])
 ]).sort((a,b)=>a.t-b.t);
 const sleepSeries=[
  {key:'before',label:'До сна',unit:'%',type:'scatter',color:'#d99b40'},
  {key:'after',label:'Сразу после',unit:'%',type:'scatter',color:'#26966b'},
  {key:'settled',label:'Через 8 с',unit:'%',type:'scatter',color:'#4f8be8'}
 ];
 if(!renderCanvasChart(panel,'Заряд перед сном и после пробуждения',sleepPoints,sleepSeries,{percent:true})){
  panel.append(svg);add(panel,'small','Оранжевый — до сна · Зелёный — после пробуждения');
 }
 const groups=new Map();for(const c of valid){const g=groups.get(c.planned)||{n:0,seconds:0,loss:0};g.n++;g.seconds+=c.elapsed;g.loss+=c.before_p-c.after_p;groups.set(c.planned,g)}
 for(const [minutes,g] of groups)add(panel,'p','Интервал '+minutes+' мин: '+g.n+' циклов · '+(g.loss*3600/g.seconds).toFixed(2)+' п.п./ч');
 const wrap=document.createElement('div');wrap.style.overflowX='auto';panel.append(wrap);const table=document.createElement('table');wrap.append(table);const header=document.createElement('tr');table.append(header);for(const h of ['Заснул','Проснулся','План','Факт','До сна','Сразу после','Через 8 с','Потеря','Энергия после сна','Расход между снами','Питание от розетки при пробуждении'])add(header,'th',h);
 const percent=v=>Number.isFinite(v)?v+'%':'—';
 for(const c of sleepCycles.slice().reverse().slice(0,100)){const row=document.createElement('tr');table.append(row);for(const v of [new Date(c.t*1000).toLocaleString('ru-RU'),new Date(c.wake*1000).toLocaleString('ru-RU'),c.planned+' мин',c.elapsed<1?'Сон не подтверждён':fmt(c.elapsed),percent(c.before_p),percent(c.immediate_p??c.after_p),percent(c.settled_p),Number.isFinite(c.before_p)&&Number.isFinite(c.after_p)?(c.before_p-c.after_p).toFixed(1)+' п.п.':'—',Number.isFinite(c.before_wh)&&Number.isFinite(c.after_wh)?(c.before_wh-c.after_wh).toFixed(2)+' Вт·ч':'—',Number.isFinite(c.between_wh)?c.between_wh.toFixed(2)+' Вт·ч':'—',c.ac===1?'Есть':'Нет'])add(row,'td',v)}
 if(sleepCycles.length>100)add(panel,'small','Показаны последние 100 циклов; график и статистика учитывают весь выбранный период.');
}
function renderExtraAnalytics(root){
 const panel=document.createElement('div');panel.className='chart-panel';root.append(panel);
 const add=(tag,t)=>{const n=document.createElement(tag);n.textContent=t;panel.append(n);return n};
 add('h3','Мониторинг оборудования');
 const ns='http://www.w3.org/2000/svg',grid=document.createElement('div');grid.className='telemetry-grid';panel.append(grid);
 const range=Number(el('telemetry-range').value),gap=({1:60,7:600,30:3600}[range]||60)*3000;
 const start=healthHistory[0]?.t||Date.now(),end=Math.max(start+1,healthHistory.at(-1)?.t||start);
 for(const [key,label,unit] of [['temperature','Температура CPU / ACPI',' °C'],['battery_temp','Температура аккумулятора',' °C'],['cpu','Загрузка CPU','%'],['cpu_mhz','Средняя частота CPU',' МГц'],['ram','Использование RAM','%'],['fan','Вентилятор (макс. RPM)',' RPM'],['health','Здоровье батареи','%'],['full','Ёмкость',' Вт·ч'],['load1','Load average (1 мин)','']]){
 const card=document.createElement('div');card.className=key==='cpu_mhz'?'chart-panel cpu-frequency-chart':'chart-panel';grid.append(card);
 const heading=document.createElement('h3');heading.textContent=label;card.append(heading);
 const points=healthHistory.filter(point=>Number.isFinite(point[key]));
 const plot=document.createElement('div');card.append(plot);
 const put=(tag,t)=>{const n=document.createElement(tag);n.textContent=t;plot.append(n);return n};
 if(!points.length){put('p',key==='fan'?'Датчик оборотов недоступен или история ещё не накоплена':'Нет данных');continue}
 const values=points.map(p=>p[key]),min=Math.min(...values),max=Math.max(...values),last=values.at(-1),avg=values.reduce((a,b)=>a+b,0)/values.length;
 put('strong',last.toFixed(1)+unit);
 if(key==='cpu_mhz') put('p','Последний замер · '+new Date(points.at(-1).t).toLocaleString('ru-RU'));
 put('p','Мин: '+min.toFixed(1)+unit+' · Среднее: '+avg.toFixed(1)+unit+' · Макс: '+max.toFixed(1)+unit+' · Точек: '+points.length);
 if(renderCanvasChart(plot,label,healthHistory.filter(point=>key!=='cpu_mhz'||point.t>=points[0].t),
  [{key,label,unit}],{gap,percent:['cpu','ram','health'].includes(key)}))continue;
 const svg=document.createElementNS(ns,'svg');svg.setAttribute('viewBox','0 0 600 180');svg.setAttribute('role','img');svg.setAttribute('aria-label',label);svg.style.width='100%';
 const shape=(tag,attrs,parent=svg)=>{const n=document.createElementNS(ns,tag);for(const [k,v] of Object.entries(attrs))n.setAttribute(k,v);parent.append(n);return n};
 const first=key==='cpu_mhz'?points[0].t:start;
 const lastTime=key==='cpu_mhz'?Math.max(first+1,points.at(-1).t):end;
 const timeTicks=key==='cpu_mhz'&&points.length===1?1:4;
 const lo=Math.min(0,min),hi=['cpu','ram','health'].includes(key)?Math.max(100,max):key==='cpu_mhz'?Math.max(400,Math.ceil(max/400)*400):Math.max(1,max);
 const px=t=>55+535*(t-first)/(lastTime-first),py=v=>150-140*(v-lo)/(hi-lo);
 for(let i=0;i<=4;i++){const v=lo+(hi-lo)*i/4,y=py(v);shape('line',{x1:55,x2:590,y1:y,y2:y,stroke:'var(--border)'});shape('text',{x:0,y:y+4,fill:'var(--muted)','font-size':10}).textContent=Number(v.toFixed(1))+unit}
 for(let i=0;i<=timeTicks;i++){const t=first+(lastTime-first)*i/timeTicks,x=px(t);shape('line',{x1:x,x2:x,y1:10,y2:150,stroke:'var(--border)','stroke-dasharray':'3 3'});shape('text',{x,y:168,'text-anchor':i===0?'start':i===timeTicks?'end':'middle',fill:'var(--muted)','font-size':10}).textContent=key==='cpu_mhz'&&points.length===1&&i>0?'':new Date(t).toLocaleString('ru-RU',range===1?{hour:'2-digit',minute:'2-digit'}:{day:'2-digit',month:'2-digit',hour:'2-digit',minute:'2-digit'})}
 let d='',prev=null;for(const p of healthHistory){if(p.t<first||p.t>lastTime)continue;if(!Number.isFinite(p[key])){prev=null;continue}d+=(prev===null||p.t-prev>gap?'M':'L')+px(p.t)+' '+py(p[key])+' ';prev=p.t}
 shape('path',{d,fill:'none',stroke:'var(--accent)','stroke-width':2});
 for(const p of points){const dot=shape('circle',{cx:px(p.t),cy:py(p[key]),r:points.length>300?1.5:3,fill:'var(--accent)'});shape('title',{},dot).textContent=new Date(p.t).toLocaleString('ru-RU')+' · '+p[key].toFixed(1)+unit}
 plot.append(svg);
 addChartInspection(plot, svg, points, label, point => px(point.t), point => py(point[key]),
  point => point[key].toLocaleString('ru-RU', {maximumFractionDigits: 2}) + unit, 10, 150);
 }
 const corePanel=document.createElement('div');corePanel.className='chart-panel';root.append(corePanel);
 const heading=document.createElement('h3');heading.textContent='Загрузка логических процессоров';corePanel.append(heading);
 const names=[...new Set(coreHistory.map(p=>p.core))].sort((a,b)=>Number(a.slice(3))-Number(b.slice(3)));
 if(!names.length){const p=document.createElement('p');p.textContent='История появится после двух опросов агента.';corePanel.append(p)}
 else {
 const timestamps = new Map();
 for (const point of coreHistory) {
  if (!timestamps.has(point.t)) timestamps.set(point.t,{t:point.t});
  timestamps.get(point.t)[point.core] = point.usage;
 }
 const coreSamples = [...timestamps.values()].sort((a,b)=>a.t-b.t);
 const coreSeries = names.map((name,i)=>({key:name,label:name.toUpperCase(),unit:'%',
  color:'hsl('+((i*137.508+210)%360)+' 65% 48%)'}));
 if (!renderCanvasChart(corePanel,'Загрузка логических процессоров',coreSamples,coreSeries,{gap,percent:true,tall:true})) {
 const svg=document.createElementNS(ns,'svg');svg.setAttribute('viewBox','0 0 600 180');svg.style.width='100%';svg.setAttribute('role','img');svg.setAttribute('aria-label','Загрузка каждого логического CPU');
 const shape=(tag,attrs,parent=svg)=>{const n=document.createElementNS(ns,tag);for(const [k,v] of Object.entries(attrs))n.setAttribute(k,v);parent.append(n);return n};
 const px=t=>45+545*(t-start)/(end-start),py=v=>150-1.4*v;
 for(let i=0;i<=4;i++){const y=py(i*25);shape('line',{x1:45,x2:590,y1:y,y2:y,stroke:'var(--border)'});shape('text',{x:0,y:y+4,fill:'var(--muted)','font-size':10}).textContent=i*25+'%';const t=start+(end-start)*i/4,x=px(t);shape('line',{x1:x,x2:x,y1:10,y2:150,stroke:'var(--border)','stroke-dasharray':'3 3'});shape('text',{x,y:168,'text-anchor':i===0?'start':i===4?'end':'middle',fill:'var(--muted)','font-size':10}).textContent=new Date(t).toLocaleString('ru-RU',range===1?{hour:'2-digit',minute:'2-digit'}:{day:'2-digit',month:'2-digit',hour:'2-digit',minute:'2-digit'})}
 const legend=document.createElement('div');legend.style.display='flex';legend.style.flexWrap='wrap';legend.style.gap='12px';
 names.forEach((name,i)=>{const color='hsl('+((i*137.508+210)%360)+' 70% 48%)',rows=coreHistory.filter(p=>p.core===name&&Number.isFinite(p.usage));if(!rows.length)return;let d='',prev=null;for(const p of rows){d+=(prev===null||p.t-prev>gap?'M':'L')+px(p.t)+' '+py(p.usage)+' ';prev=p.t}const group=shape('g',{});shape('path',{d,fill:'none',stroke:color,'stroke-width':2},group);for(const p of rows){const dot=shape('circle',{cx:px(p.t),cy:py(p.usage),r:rows.length>300?1:2.5,fill:color},group);shape('title',{},dot).textContent=name.toUpperCase()+' · '+new Date(p.t).toLocaleString('ru-RU')+' · '+p.usage.toFixed(1)+'%'}const label=document.createElement('label');const cb=document.createElement('input');cb.type='checkbox';cb.checked=true;cb.onchange=()=>{group.style.display=cb.checked?'':'none'};const text=document.createElement('span');text.style.color=color;text.textContent=name.toUpperCase()+' · '+rows.at(-1).usage.toFixed(1)+'%';label.append(cb,text);legend.append(label)});
 corePanel.append(legend,svg);
 }
 }
 const stats=document.createElement('div');stats.className='chart-panel';root.append(stats);
 const h=document.createElement('h3');h.textContent='Статистика электросети';stats.append(h);
 const off=gridIntervals.filter(x=>x[2]===0).map(x=>(x[1]-x[0])/3600000);
 const p=document.createElement('p');p.textContent='Подтверждённые отключения: '+gridTransitions+' · Без сети по наблюдениям: '+off.reduce((a,b)=>a+b,0).toFixed(2)+' ч · Максимальный непрерывный наблюдаемый отрезок: '+Math.max(0,...off).toFixed(2)+' ч';stats.append(p);
 const note=document.createElement('small');note.textContent='Периоды сна и пропуски измерений не считаются отключениями.';stats.append(note);
 const groups=new Map();for(const c of sleepCycles){if(c.ac!==0||c.elapsed<60||!Number.isFinite(c.before_p)||!Number.isFinite(c.after_p)||c.before_p<c.after_p)continue;const g=groups.get(c.planned)||{n:0,loss:0,seconds:0};g.n++;g.loss+=c.before_p-c.after_p;g.seconds+=c.elapsed;groups.set(c.planned,g)}
 const eligible=[...groups].filter(([k,g])=>g.n>=5&&g.seconds>=3600).sort((a,b)=>a[1].loss/a[1].seconds-b[1].loss/b[1].seconds);
 const rec=document.createElement('p');rec.textContent=eligible.length>=2?'Рекомендация: проверить интервал '+eligible[0][0]+' мин — у него наименьшая наблюдаемая потеря заряда за час цикла. Это не учитывает расход между циклами.':'Для сравнения интервалов нужно минимум 5 циклов и час наблюдений на каждый из двух интервалов.';stats.append(rec);
 const button=document.createElement('button');button.textContent='Экспорт телеметрии CSV';button.type='button';button.onclick=()=>{const keys=['t','p','w','ac','remaining','sleep','low','critical','draw'];const csv=[keys.join(','),...telemetry.map(row=>keys.map(k=>k==='t'?new Date(row.t).toISOString():row[k]??'').join(','))].join('\n');const url=URL.createObjectURL(new Blob([csv],{type:'text/csv;charset=utf-8'}));const a=document.createElement('a');a.href=url;a.download='ppm-telemetry.csv';a.click();setTimeout(()=>URL.revokeObjectURL(url),1000)};stats.append(button);
}
function renderBatteryHealth(root,status){
 const b=status.battery_info||{},panel=document.createElement('div');panel.className='chart-panel';root.append(panel);
 const add=(tag,t)=>{const n=document.createElement(tag);n.textContent=t;panel.append(n);return n};
 const fmt=(v,u)=>Number.isFinite(v)?v+u:'—';
 add('h3','Здоровье аккумулятора');add('strong',fmt(b.health_percent,'%'));
 add('p','Фактическая ёмкость: '+fmt(b.energy_full_wh,' Вт·ч')+' · Заводская: '+fmt(b.design_wh,' Вт·ч')+' · Циклы: '+fmt(b.cycle_count,''));
 add('small','Оценка по данным контроллера батареи; недоступные показатели не подменяются нулями.');
}
function renderRecoveryHistory(root){
 const panel=document.createElement('div');panel.className='chart-panel';root.append(panel);
 const add=(parent,tag,text)=>{const n=document.createElement(tag);n.textContent=text;parent.append(n);return n};
 add(panel,'h3','Восстановление контейнеров и VM');
 if(!recoveryHistory.length){add(panel,'p','Нет записанных попыток запуска за выбранный период.');return}
 const ok=recoveryHistory.filter(r=>r.success===1);
 add(panel,'p','Попыток: '+recoveryHistory.length+' · Успешных: '+ok.length+' · Ошибок: '+(recoveryHistory.length-ok.length)+' · Среднее время успешного запуска: '+(ok.length?(ok.reduce((s,r)=>s+r.seconds,0)/ok.length).toFixed(1)+' с':'—'));
 const wrap=document.createElement('div');wrap.style.overflowX='auto';panel.append(wrap);
 const table=document.createElement('table');wrap.append(table);const header=add(table,'tr','');
 for(const h of ['Время','Тип','ID','Длительность','Результат'])add(header,'th',h);
 for(const r of recoveryHistory){const row=add(table,'tr','');for(const v of [new Date(r.t*1000).toLocaleString('ru-RU'),r.kind==='ct'?'LXC':'VM',r.guest,Number(r.seconds).toFixed(1)+' с',r.success===1?'Запущен':'Ошибка'])add(row,'td',v)}
 add(panel,'small','Последние 500 попыток. Статус запуска не подтверждает доступность приложения внутри гостя.');
}
const canvasCharts = new Map();
const canvasWindows = new Map();
const overviewChartGroup = 'ppm-overview';
let overviewChartDomain = null;

function destroyCanvasCharts(root) {
 if (root.id === 'status') window.echarts?.disconnect(overviewChartGroup);
 for (const chart of canvasCharts.get(root) || []) {
  chart.observer.disconnect();
  chart.plot.dispose();
 }
 canvasCharts.delete(root);
}

function enableCanvasSelection(mount, plot, grid) {
 const overlay = document.createElement('div');
 overlay.className = 'canvas-selection';
 overlay.hidden = true;
 overlay.style.top = grid.top + 'px';
 overlay.style.bottom = grid.bottom + 'px';
 mount.append(overlay);
 let anchor = null;
 const pointer = event => {
  const box = mount.getBoundingClientRect();
  return [event.clientX-box.left,event.clientY-box.top];
 };
 mount.addEventListener('pointerdown', event => {
  const point = pointer(event);
  if (event.button !== 0 || event.pointerType === 'touch' || !plot.containPixel({gridIndex:0},point)) return;
  anchor = {id:event.pointerId,x:point[0]};
  mount.setPointerCapture(event.pointerId);
 });
 mount.addEventListener('pointermove', event => {
  if (!anchor || event.pointerId !== anchor.id) return;
  const [x] = pointer(event);
  if (Math.abs(x-anchor.x)<5) return;
  overlay.style.left = Math.min(x,anchor.x)+'px';
  overlay.style.width = Math.abs(x-anchor.x)+'px';
  overlay.hidden = false;
 });
 function clear() {anchor=null;overlay.hidden=true}
 mount.addEventListener('pointerup', event => {
  if (!anchor || event.pointerId !== anchor.id) return;
  const [x] = pointer(event);
  const first = anchor.x;
  clear();
  if (Math.abs(x-first)<5) return;
  const startValue = plot.convertFromPixel({xAxisIndex:0},Math.min(x,first));
  const endValue = plot.convertFromPixel({xAxisIndex:0},Math.max(x,first));
  if (Number.isFinite(startValue) && Number.isFinite(endValue) && endValue>startValue)
   plot.dispatchAction({type:'dataZoom',startValue,endValue});
 });
 mount.addEventListener('pointercancel',clear);
 mount.addEventListener('lostpointercapture',clear);
}

function renderCanvasChart(panel, label, rows, series, options = {}) {
 const library = window.echarts;
 if (!library || !rows.length) return false;
 const root = panel.closest('#status, #storage-smart');
 if (!root) return false;
 const linked = root.id === 'status';
 const rangeKey = el('telemetry-range').value + ':' + (linked ? overviewChartGroup : label);
 const style = getComputedStyle(panel);
 const color = name => style.getPropertyValue(name).trim();
 const accent = color('--accent'), muted = color('--muted'), border = color('--border');
 const mount = document.createElement('div');
 mount.className = options.tall ? 'canvas-chart canvas-chart-tall' : 'canvas-chart';
 mount.setAttribute('aria-label', label);
 const reading = document.createElement('p');
 reading.className = 'chart-reading';
 reading.textContent = 'Наведите курсор для просмотра значений. Полоса под графиком меняет период.';
 const reset = document.createElement('button');
 reset.type = 'button';
 reset.textContent = 'Сбросить масштаб';
 const controls = document.createElement('div');
 controls.className = 'chart-controls';
 controls.append(reset);
 panel.append(controls, mount, reading);

 const samples = [];
 for (const row of rows) {
  const previous = samples.at(-1);
  if (previous && options.gap && row.t - previous.t > options.gap) {
   samples.push({t:(previous.t + row.t) / 2});
  }
  samples.push(row);
 }
 const first = rows[0].t, last = rows.at(-1).t;
 const min = linked && overviewChartDomain ? overviewChartDomain.min : first - (first === last ? 30000 : 0);
 const max = linked && overviewChartDomain ? overviewChartDomain.max : last + (first === last ? 30000 : 0);
 const saved = canvasWindows.get(rangeKey);
 const start = saved?.start ?? 0, end = saved?.end ?? 100;
 controls.hidden = start === 0 && end === 100;
 const axis = unit => ({
  type:'value', name:unit.trim(), nameTextStyle:{color:muted},
  axisLabel:{color:muted}, splitLine:{lineStyle:{color:border}}
 });
 const primary = axis(series[0].unit);
 if (options.forecast) primary.scale = true;
 if (options.percent) Object.assign(primary,{min:0,max:100});
 if (options.stateLabels) Object.assign(primary,{min:0,max:2,interval:1,
  axisLabel:{color:muted,formatter:value=>options.stateLabels[value]}});
 const byTime = new Map(rows.map(row => [row.t,row]));
 const formatter = items => {
  const valid = items.filter(item => Number.isFinite(item.value?.[1]));
  if (!valid.length) {
   reading.textContent = 'В этот момент измерений нет.';
   return '';
  }
  const time = valid[0].value[0];
  if (!Number.isFinite(time)) return '';
  const lines = [new Date(time).toLocaleString('ru-RU')];
  for (const item of valid) {
   const value = item.value[1];
   lines.push(item.seriesName + ' · '
    + (options.stateLabels?.[value] ?? value.toLocaleString('ru-RU',{maximumFractionDigits:2}) + series[item.seriesIndex].unit));
  }
  const mode = byTime.get(time)?.cpu_mode;
  if (mode) lines.push('Режим CPU · ' + mode.split(',').join(' / '));
  reading.textContent = lines.join(' · ');
  return lines.join('\n');
 };
 const config = {
  animation:false,
  grid:{left:options.stateLabels?85:56,right:options.secondary?56:22,top:series.length>1?50:38,bottom:58},
  legend:{show:series.length>1,type:'scroll',right:85,textStyle:{color:color('--text')}},
  tooltip:{trigger:'axis',renderMode:'richText',confine:true,axisPointer:{type:'cross'},formatter},
  xAxis:{type:'time',min,max,axisLabel:{color:muted,hideOverlap:true},axisLine:{lineStyle:{color:border}}},
  yAxis:[primary,...(options.secondary?[{...axis(' МГц'),splitLine:{show:false}}]:[])],
  dataZoom:[
   {type:'inside',xAxisIndex:0,start,end,filterMode:'none',zoomOnMouseWheel:'shift',moveOnMouseWheel:false,moveOnMouseMove:false},
   {type:'slider',xAxisIndex:0,start,end,filterMode:'none',bottom:8,height:22,textStyle:{color:muted},borderColor:border}
  ],
  series:series.map(item=>({
   type:item.type||'line',step:item.step,name:item.label,yAxisIndex:item.scale==='cpu'?1:0,
   data:samples.map(sample=>[sample.t,Number.isFinite(sample[item.key])?sample[item.key]:null]),
   connectNulls:false,showSymbol:rows.filter(row=>Number.isFinite(row[item.key])).length<=25,symbolSize:5,
   itemStyle:{color:item.color||accent},lineStyle:{width:2,type:item.dash?'dashed':'solid'}
  }))
 };
 let plot;
 try {
  plot = library.init(mount,null,{renderer:'canvas'});
  if (linked) plot.group = overviewChartGroup;
  plot.setOption(config);
  enableCanvasSelection(mount,plot,config.grid);
  reset.onclick = () => plot.dispatchAction({type:'dataZoom',start:0,end:100});
  plot.on('datazoom', () => {
   const zoom = plot.getOption().dataZoom[0];
   controls.hidden = zoom.start === 0 && zoom.end === 100;
   if (controls.hidden) canvasWindows.delete(rangeKey);
   else canvasWindows.set(rangeKey,{start:zoom.start,end:zoom.end});
  });
  const observer = new ResizeObserver(() => {
   if (mount.clientWidth > 0) plot.resize();
  });
  observer.observe(mount);
  if (!canvasCharts.has(root)) canvasCharts.set(root, []);
  canvasCharts.get(root).push({observer,plot});
  return true;
 } catch (error) {
  plot?.dispose();
  controls.remove();mount.remove();reading.remove();
  console.warn('Chart unavailable', error);
  return false;
 }
}

const chartWindows = new Map();

function enableChartControls(root) {
 const range = el('telemetry-range').value;
 for (const svg of root.querySelectorAll('svg[viewBox]')) {
  const [left, top, width, height] = svg.getAttribute('viewBox').split(/\s+/).map(Number);
  const label = svg.getAttribute('aria-label');
  const key = range + ':' + label;
  const saved = chartWindows.get(key);
  let zoom = saved?.zoom ?? 1;
  let offset = saved?.offset ?? 0;

  const controls = document.createElement('div');
  controls.className = 'chart-controls';
  controls.setAttribute('role', 'group');
  controls.setAttribute('aria-label', 'Масштаб графика «' + label + '»');
  const pan = document.createElement('input');
  pan.type = 'range';
  pan.min = '0';
  pan.max = '1000';
  pan.setAttribute('aria-label', 'Положение окна графика «' + label + '»');
  const buttons = [];
  for (const [text, scale] of [['Приблизить', 2], ['Отдалить', 0.5], ['Сбросить', null]]) {
   const button = document.createElement('button');
   button.type = 'button';
   button.textContent = text;
   button.onclick = () => {
    zoomAt(scale === null ? 1 : zoom * scale, 0.5);
   };
   controls.append(button);
   buttons.push(button);
  }
  const scaleText = document.createElement('output');
  controls.append(pan, scaleText);
  svg.before(controls);
  svg.classList.add('interactive-chart');
  svg.style.aspectRatio = width + ' / ' + height;
  svg.setAttribute('preserveAspectRatio', 'none');
  pan.oninput = () => {
   offset = Number(pan.value) / 1000 * (1 - 1 / zoom);
   update();
  };
  function update() {
   svg.setAttribute('viewBox', [left + width * offset, top, width / zoom, height].join(' '));
   pan.value = String(zoom === 1 ? 0 : Math.round(1000 * offset / (1 - 1 / zoom)));
   pan.disabled = buttons[1].disabled = buttons[2].disabled = zoom === 1;
   buttons[0].disabled = zoom === 16;
   scaleText.textContent = Number(zoom.toFixed(1)) + '×';
   svg.style.setProperty('--chart-label-scale', 1 / zoom);
   if (zoom === 1) chartWindows.delete(key);
   else chartWindows.set(key, {zoom, offset});
  }
  function zoomAt(nextZoom, fraction) {
   const anchor = offset + fraction / zoom;
   zoom = Math.max(1, Math.min(16, nextZoom));
   offset = Math.max(0, Math.min(1 - 1 / zoom, anchor - fraction / zoom));
   update();
  }
  function fractionAt(clientX) {
   const rect = svg.getBoundingClientRect();
   return Math.max(0, Math.min(1, (clientX - rect.left) / Math.max(1, rect.width)));
  }
  const selection = document.createElementNS(svg.namespaceURI, 'rect');
  selection.setAttribute('y', top);
  selection.setAttribute('height', height);
  selection.setAttribute('class', 'chart-selection');
  selection.style.display = 'none';
  svg.append(selection);
  let drag = null;
  svg.addEventListener('pointerdown', event => {
   if (event.button !== 0 || event.pointerType === 'touch') return;
   drag = {id:event.pointerId, x:event.clientX, start:fractionAt(event.clientX)};
   svg.setPointerCapture(event.pointerId);
  });
  svg.addEventListener('pointermove', event => {
   if (!drag || event.pointerId !== drag.id || Math.abs(event.clientX - drag.x) < 5) return;
   const end = fractionAt(event.clientX);
   selection.setAttribute('x', left + width * (offset + Math.min(drag.start, end) / zoom));
   selection.setAttribute('width', width * Math.abs(end - drag.start) / zoom);
   selection.style.display = '';
  });
  svg.addEventListener('pointerup', event => {
   if (!drag || event.pointerId !== drag.id) return;
   const end = fractionAt(event.clientX);
   const first = Math.min(drag.start, end);
   const last = Math.max(drag.start, end);
   if (Math.abs(event.clientX - drag.x) >= 5 && last > first) {
    const center = offset + (first + last) / (2 * zoom);
    zoom = Math.min(16, zoom / (last - first));
    offset = Math.max(0, Math.min(1 - 1 / zoom, center - 0.5 / zoom));
    update();
   }
   cancelSelection();
  });
  function cancelSelection() {
   drag = null;
   selection.style.display = 'none';
  }
  svg.addEventListener('pointercancel', cancelSelection);
  svg.addEventListener('lostpointercapture', cancelSelection);
  svg.addEventListener('wheel', event => {
   if (!event.shiftKey || !event.deltaY) return;
   event.preventDefault();
   zoomAt(zoom * (event.deltaY < 0 ? 1.25 : 0.8), fractionAt(event.clientX));
  }, {passive:false});
  svg.addEventListener('dblclick', () => zoomAt(1, 0.5));
  svg.addEventListener('keydown', event => {
   if (event.key === 'Escape') {
    cancelSelection();
    zoomAt(1, 0.5);
   }
  });
  update();
  if (!svg.hasAttribute('tabindex')) enableChartTitles(svg);
 }
}

function enableChartTitles(svg) {
 const items = Array.from(svg.querySelectorAll('circle > title, rect > title'), title => {
  const element = title.parentElement;
  const circle = element.localName === 'circle';
  const x = Number(element.getAttribute(circle ? 'cx' : 'x'));
  return {element, x, end: circle ? x : x + Number(element.getAttribute('width')),
          y: circle ? Number(element.getAttribute('cy')) : null, text: title.textContent};
 }).sort((a, b) => a.x - b.x);
 if (!items.length) return;
 const reading = document.createElement('p');
 reading.className = 'chart-reading';
 const hint = 'Наведите курсор или используйте стрелки. Выделите участок мышью для приближения.';
 reading.textContent = hint;
 svg.after(reading);
 svg.setAttribute('tabindex', '0');
 svg.setAttribute('aria-label', svg.getAttribute('aria-label') + '. ' + hint);
 let selected = null;
 function show(item) {
  selected?.element.classList.remove('chart-highlight');
  selected = item;
  selected?.element.classList.add('chart-highlight');
  reading.textContent = selected?.text || hint;
 }
 function visibleItems() {
  const view = svg.viewBox.baseVal;
  return items.filter(item => item.end >= view.x && item.x <= view.x + view.width
   && getComputedStyle(item.element).display !== 'none'
   && !item.element.closest('g[style*="display: none"]'));
 }
 function inspect(event) {
  const matrix = svg.getScreenCTM();
  if (!matrix) return;
  const point = new DOMPoint(event.clientX, event.clientY).matrixTransform(matrix.inverse());
  let best = null;
  let distance = Infinity;
  for (const item of visibleItems()) {
   const x = Math.max(item.x, Math.min(item.end, point.x));
   const score = Math.hypot((x - point.x) * matrix.a, item.y === null ? 0 : (item.y - point.y) * matrix.d);
   if (score < distance) {
    best = item;
    distance = score;
   }
  }
  show(best);
 }
 svg.addEventListener('pointermove', inspect);
 svg.addEventListener('pointerdown', inspect);
 svg.addEventListener('pointerleave', event => {
  if (event.pointerType !== 'touch' && document.activeElement !== svg) show(null);
 });
 svg.addEventListener('blur', () => show(null));
 svg.addEventListener('keydown', event => {
  if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
  const visible = visibleItems();
  if (!visible.length) return;
  const current = visible.indexOf(selected);
  const next = {ArrowLeft: current - 1, ArrowRight: current + 1, Home: 0, End: visible.length - 1}[event.key];
  show(visible[Math.max(0, Math.min(visible.length - 1, next))]);
  event.preventDefault();
 });
}

function addChartInspection(panel, svg, points, label, x, y, value, top, bottom) {
 const ns = svg.namespaceURI;
 const cursor = document.createElementNS(ns, 'line');
 cursor.setAttribute('y1', top);
 cursor.setAttribute('y2', bottom);
 cursor.setAttribute('stroke', 'var(--muted)');
 cursor.setAttribute('stroke-dasharray', '4 3');
 const marker = document.createElementNS(ns, 'circle');
 marker.setAttribute('r', '5');
 marker.setAttribute('fill', 'var(--accent)');
 marker.setAttribute('stroke', 'var(--surface)');
 svg.append(cursor, marker);

 const detail = document.createElement('p');
 detail.className = 'chart-reading';
 const hint = 'Наведите курсор или используйте стрелки. Выделите участок мышью для приближения.';
 detail.textContent = hint;
 panel.append(detail);
 svg.setAttribute('tabindex', '0');
 svg.setAttribute('aria-label', label + '. ' + hint);

 let index = -1;
 function show(next) {
  index = next;
  const point = points[index];
  const position = x(point);
  cursor.style.display = marker.style.display = '';
  cursor.setAttribute('x1', position);
  cursor.setAttribute('x2', position);
  marker.setAttribute('cx', position);
  marker.setAttribute('cy', y(point));
  detail.textContent = new Date(point.t).toLocaleString('ru-RU') + ' · ' + value(point);
 }
 function clear() {
  cursor.style.display = marker.style.display = 'none';
  detail.textContent = hint;
 }
 function inspect(event) {
  const transform = svg.getScreenCTM();
  if (!transform) return;
  const position = new DOMPoint(event.clientX, event.clientY).matrixTransform(transform.inverse()).x;
  let first = 0;
  let last = points.length - 1;
  while (first < last) {
   const middle = Math.floor((first + last) / 2);
   if (x(points[middle]) < position) first = middle + 1;
   else last = middle;
  }
  if (first > 0 && position - x(points[first - 1]) <= x(points[first]) - position) first--;
  show(first);
 }
 svg.addEventListener('pointermove', inspect);
 svg.addEventListener('pointerdown', inspect);
 svg.addEventListener('pointerleave', event => {
  if (event.pointerType !== 'touch' && document.activeElement !== svg) clear();
 });
 svg.addEventListener('focus', () => show(index < 0 ? points.length - 1 : index));
 svg.addEventListener('blur', clear);
 svg.addEventListener('keydown', event => {
  const next = {ArrowLeft: index - 1, ArrowRight: index + 1, Home: 0, End: points.length - 1}[event.key];
  if (!Number.isInteger(next)) return;
  event.preventDefault();
  show(Math.max(0, Math.min(points.length - 1, next)));
 });
 clear();
}

async function focusOutageChart(timestamp) {
 const range = el('telemetry-range');
 const end = Date.now();
 const age = (end-timestamp+900000)/86400000;
 if (age > Number(range.value)) {
  range.value = String(age <= 7 ? 7 : 30);
  await loadTelemetry();
 }
 const domain = overviewChartDomain;
 if (!domain) return;
 const percent = time => Math.max(0,Math.min(100,100*(time-domain.min)/(domain.max-domain.min)));
 const start = percent(timestamp-900000), stop = percent(timestamp+900000);
 const chart = (canvasCharts.get(el('status')) || [])[0]?.plot;
 if (!chart || stop <= start) return;
 chart.dispatchAction({type:'dataZoom',start,end:stop});
 el('status').querySelector('.telemetry-grid-primary')?.scrollIntoView({block:'start'});
}

function renderSleepTest(root, status) {
 const panel = document.createElement('section');
 panel.className = 'chart-panel';
 const heading = document.createElement('h3');
 heading.textContent = 'Тест сна и пробуждения';
 const info = document.createElement('p');
 const test = status.sleep_test || {phase:'unavailable'};
 const number = value => Number.isFinite(value) ? value+'%' : '—';
 const phases = {idle:'Тест ещё не запускался.',queued:'Тест запланирован. Агент запустит его в ближайшем цикле.',
  running:'Тест выполняется.',waiting_recovery:'Восстановление гостей ещё не завершилось.',
  unavailable:'Тест недоступен.'};
 const result = [];
 if (phases[test.phase]) result.push(phases[test.phase]);
 if (test.reason) result.push(test.reason);
 if (test.power_before) result.push(test.power_before==='ac'?'Тест от розетки':'Тест от батареи');
 if (test.woke) result.push('Сон подтверждён · '+(test.suspended_seconds??test.elapsed)+' с');
 if (test.woke) result.push('Заряд до сна '+number(test.before)+' · сразу '+number(test.after)+' · через 8 с '+number(test.settled));
 if (test.recovered===true) result.push('Сохранённые гости восстановлены');
 info.textContent = result.join(' · ') || 'Тест завершён.';
 info.setAttribute('role','status');
 const button = document.createElement('button');
 button.type = 'button';
 button.textContent = 'Запустить тест на 2 минуты';
 button.disabled = ['queued','running','waiting_recovery','unavailable'].includes(test.phase) || Boolean(status.saved_state);
 button.onclick = async () => {
  if (!confirm('PPM штатно остановит LXC и VM и попробует усыпить сервер на 2 минуты. Веб-панель и сервисы на это время отключатся. Запустить тест?')) return;
  button.disabled = true;
  try {
   await request('sleep-test',{});
   info.textContent = phases.queued;
  } catch(error) {
   info.textContent = error.message;
   button.disabled = false;
  }
 };
 panel.append(heading,info,button);
 root.append(panel);
}

let outageHistoryOpen = false;
function renderOutageHistory(root) {
 if (!outageHistory.length) return;
 const section = document.createElement('details');section.className='chart-panel';
 section.open=outageHistoryOpen;section.ontoggle=()=>{outageHistoryOpen=section.open};
 const heading = document.createElement('summary');heading.textContent='История отключений';
 const wrap=document.createElement('div');wrap.style.overflowX='auto';
 const table=document.createElement('table');
 const addRow=(values,tag)=>{
  const row=document.createElement('tr');
  for(const value of values){
   const cell=document.createElement(tag);cell.textContent=value;row.append(cell);
  }
  table.append(row);
 };
 const timestamp=value=>new Date(value).toLocaleString('ru-RU');
 const percent=value=>Number.isFinite(value)?value+'%':'—';
 const wh=value=>Number.isFinite(value)?value.toFixed(2)+' Вт·ч':'—';
 addRow(['Начало по замерам','Возврат питания','Длительность','Заряд','Работа от батареи','Сон','Успешные запуски гостей'],'th');
 for(const outage of outageHistory){
  const minutes=Math.round((outage.end_ms-outage.start_ms)/60000);
  addRow([timestamp(outage.start_ms),outage.ongoing?'Не зафиксирован':timestamp(outage.end_ms),
   Math.floor(minutes/60)+' ч '+minutes%60+' мин',percent(outage.start_percent)+' → '+percent(outage.end_percent),
   wh(outage.usage.awake_wh),wh(outage.usage.asleep_wh),
   outage.guest_attempts?outage.guest_successes+' из '+outage.guest_attempts:'Нет записей'],'td');
 }
 wrap.append(table);section.append(heading,wrap);root.append(section);
}

function renderOutageReport(root) {
 const panel = document.createElement('section');
 panel.className = 'chart-panel';
 root.append(panel);
 const add = (tag,text,parent=panel) => {
  const node = document.createElement(tag);
  node.textContent = text;
  parent.append(node);
  return node;
 };
 add('h3','Последнее отключение питания');
 const outage = latestOutage;
 if (!outage) {
  add('p',telemetryError?'Данные об отключениях недоступны':'Отключений в истории пока нет');
  return;
 }
 const time = value => new Date(value).toLocaleString('ru-RU');
 const duration = seconds => {
  const minutes = Math.round(seconds/60);
  return Math.floor(minutes/60)+' ч '+minutes%60+' мин';
 };
 const percent = value => Number.isFinite(value) ? value+'%' : '—';
 const wh = value => Number.isFinite(value) ? value.toFixed(2)+' Вт·ч' : 'нет данных';
 add('p',time(outage.start_ms)+' — '+(outage.ongoing?'последнее наблюдение '+time(outage.end_ms):time(outage.end_ms))
  +' · Оценка длительности '+duration((outage.end_ms-outage.start_ms)/1000));
 add('p','Заряд на батарее: '+percent(outage.start_percent)+' → '+percent(outage.end_percent));
 if(!outage.start_observed) add('small','Начало отключения может быть раньше первого замера.');
 const coverage=outage.usage;
 add('p','Работа от батареи: '+wh(coverage.awake_wh)+' · Сон: '+wh(coverage.asleep_wh)
  +' · Между снами: '+wh(outage.between_wh));
 add('small','Покрыто замерами: '+duration(coverage.awake_seconds)+' работы и '+duration(coverage.asleep_seconds)
  +' сна. Расход между снами может пересекаться с расходом при работе.');
 const labels = {AC_LOST:'Питание пропало',AC_RESTORED:'Питание вернулось',SLEEP_STARTED:'Попытка сна',
  SLEEP_FAILED:'Сон не состоялся',SERVER_WOKE:'Пробуждение',BATTERY_CRITICAL:'Критический заряд',
  HOST_POWEROFF:'Выключение хоста',GUESTS_RESTORED:'Гости восстановлены',GUEST_START:'Запуск гостя'};
 const list = add('ul','');list.className='outage-events';
 for (const event of outage.events) {
  const row = add('li','',list);
  const detail = [time(event.timestamp_ms),labels[event.type],event.reason,
   Number.isFinite(event.battery_percent)?percent(event.battery_percent):'',
   event.type==='GUEST_START'?(event.success?'успешно':'ошибка'):''].filter(Boolean).join(' · ');
  add('span',detail,row);
  const button = add('button','На графике',row);button.type='button';
  button.setAttribute('aria-label','На графике: '+detail);
  button.onclick = () => focusOutageChart(event.timestamp_ms);
 }
}

function renderCpuComparison(root) {
 const panel = document.createElement('section');panel.className='chart-panel';
 const heading = document.createElement('h3');heading.textContent='Режимы CPU на батарее';
 panel.append(heading);
 for (const mode of ['powersave','schedutil']) {
  const profile = batteryUsage?.profiles?.[mode];
  const row = document.createElement('p');
  row.textContent = mode+' · '+(profile?.seconds ? (profile.wh*3600/profile.seconds).toFixed(2)
   +' Вт в среднем · '+(profile.seconds/60).toFixed(1)+' мин замеров':'нет замеров в выбранном периоде');
  panel.append(row);
 }
 const note=document.createElement('small');note.textContent='Сравнивайте периоды с похожей нагрузкой.';
 panel.append(note);root.append(panel);
}

const openForecasts = new Set();
function renderTelemetry(root,status){
 latestStatus=status;
 const percent=status.battery_percent==null?NaN:Number(status.battery_percent);
 const power=status.battery_info?.power_w==null?NaN:Number(status.battery_info.power_w);

 const powerSection=overviewSection(root,'overview-power','Заряд и питание');
 const hero=document.createElement('div');hero.className='battery-hero';
 const gauge=document.createElement('div');gauge.className='battery-gauge';gauge.style.setProperty('--level',(Number.isFinite(percent)?Math.max(0,Math.min(100,percent)):0)+'%');gauge.style.setProperty('--gauge-color',percent<=20?'#ef7777':percent<=35?'#d99b40':'var(--green)');
 const number=document.createElement('strong');number.textContent=Number.isFinite(percent)?percent+'%':'—';gauge.append(number);
 const copy=document.createElement('div');const heading=document.createElement('h3');heading.textContent=status.ac_online?'Питание от электросети':'Питание от аккумулятора';const note=document.createElement('p');note.className='settings-hint';note.textContent=Number.isFinite(power)?'Мощность аккумулятора: '+power+' Вт':'Мощность неизвестна';copy.append(heading,note);hero.append(gauge,copy);powerSection.append(hero);
 renderBatteryHealth(powerSection,status);
 const charts=overviewSection(root,'overview-charts','Графики питания');
 const grid=document.createElement('div');grid.className='telemetry-grid telemetry-grid-primary';charts.append(grid);
 const last=telemetry.at(-1);
 const fmt=v=>Number.isFinite(v)?Math.floor(v/60)+' ч '+Math.round(v%60)+' мин':'—';
 const range=Number(el('telemetry-range').value),gap=({1:60,7:600,30:3600}[range]||60)*3000;
 const start=telemetry[0]?.t||Date.now(),end=last?.t||start+1;
 for(const [key,title,unit] of [['p','Динамика заряда','%'],['w','Мощность аккумулятора',' Вт'],['remaining','До полного разряда',' мин'],['sleep','До автоматического сна',' мин']]){
  const panel=document.createElement('div');panel.className='chart-panel';grid.append(panel);
  const h=document.createElement('h3');h.textContent=title;panel.append(h);
  const forecast=key==='remaining'||key==='sleep';
  const data=telemetry.filter(point=>Number.isFinite(point[key]));
  if(forecast&&status.ac_online){
   const label=document.createElement('p');label.className='settings-hint';
   label.textContent='Прогноз доступен при разряде аккумулятора.';
   panel.append(label);
   if(!data.length)continue;
   const details=document.createElement('details');
   details.open=openForecasts.has(key);
   const summary=document.createElement('summary');
   summary.textContent='История прогноза · '+data.length+' замеров';
   const history=document.createElement('div');
   details.append(summary,history);panel.append(details);
   let drawn=false;
   const showHistory=()=>{
    if(!details.isConnected||!details.open||drawn)return;
    drawn=true;draw(history);
    if(history.querySelector('svg[viewBox]'))enableChartControls(history);
   };
   details.ontoggle=()=>{
    if(details.open){openForecasts.add(key);showHistory()}
    else openForecasts.delete(key);
   };
   if(details.open)requestAnimationFrame(showHistory);
   continue;
  }
  const value=document.createElement('strong');
  value.textContent=key==='p'?(Number.isFinite(percent)?percent+'%':'—'):
   key==='w'?(Number.isFinite(power)?power+' Вт':'—'):fmt(last?.[key]);
  panel.append(value);
  const caption=document.createElement('p');caption.className='settings-hint';
  caption.textContent=(key==='sleep'?'Прогноз до настроенного порога сна, без учёта задержек':'История агента · выбранный период')
   +' · Замеров: '+data.length+(range===1?'':' (агрегировано)');
  panel.append(caption);
  if(!data.length){const p=document.createElement('p');p.textContent=telemetryError?'История недоступна: '+telemetryError:'Нет измерений за выбранный период';panel.append(p);continue}
  draw(panel);
  function draw(panel){
  const series = [{key,label:title,unit}];
  const frequency = key==='w' && telemetry.some(point=>Number.isFinite(point.cpu_mhz));
  if(frequency) series.push({key:'cpu_mhz',label:'CPU',unit:' МГц',scale:'cpu',color:'#d68135',dash:[5,4]});
  if(renderCanvasChart(panel,title,telemetry,series,{gap,percent:key==='p',forecast,secondary:frequency,tall:!forecast}))return;
  const ns='http://www.w3.org/2000/svg',svg=document.createElementNS(ns,'svg');svg.setAttribute('viewBox','0 0 600 220');svg.setAttribute('role','img');svg.setAttribute('aria-label',title);
  const add=(tag,attrs,parent=svg)=>{const n=document.createElementNS(ns,tag);for(const [k,v] of Object.entries(attrs))n.setAttribute(k,v);parent.append(n);return n};
  const max=key==='p'?100:Math.max(1,...data.map(x=>x[key])),min=Math.min(0,...data.map(x=>x[key])),span=Math.max(1,max-min);
  const cpuData = key === 'w' ? telemetry.filter(point => Number.isFinite(point.cpu_mhz)) : [];
  const cpuMax = cpuData.length ? Math.ceil(Math.max(...cpuData.map(point => point.cpu_mhz)) / 400) * 400 : 0;
  const right = cpuMax ? 545 : 590;
  const px=t=>45+(right-45)*(t-start)/Math.max(1,end-start),py=v=>190-180*(v-min)/span;
  if (cpuMax) {
   const legend = document.createElement('p');
   legend.textContent = 'Сплошная линия — мощность (левая шкала). Пунктир — частота CPU (правая шкала).';
   panel.append(legend);
   for (let i = 0; i <= 4; i++) {
    add('text',{x:right+5,y:14+i*45,fill:'var(--muted)','font-size':10}).textContent =
     Math.round(cpuMax * (1-i/4)) + ' МГц';
   }
   let previous = null;
   let path = '';
   for (const point of telemetry) {
    if (!Number.isFinite(point.cpu_mhz)) {previous = null; continue}
    path += (previous && point.t-previous.t<=gap ? 'L' : 'M') + px(point.t) + ' ' + (190-180*point.cpu_mhz/cpuMax) + ' ';
    previous = point;
   }
   add('path',{d:path,fill:'none',stroke:'#d68135','stroke-width':2,'stroke-dasharray':'4 3'});
  }
  for(const [a,b,state] of gridIntervals){const left=Math.max(start,a),right=Math.min(end,b);if(state===0&&right>left)add('rect',{x:px(left),y:10,width:px(right)-px(left),height:180,fill:'#d97757',opacity:'.12'})}
  for(let i=0;i<=4;i++){const y=10+i*45;add('line',{x1:45,x2:right,y1:y,y2:y,stroke:'var(--border)'});add('text',{x:0,y:y+4,fill:'var(--muted)','font-size':10}).textContent=Math.round(max-i*span/4)+unit}
  const tickCount=range===1?5:4;
  for(let i=0;i<=tickCount;i++){const t=start+(end-start)*i/tickCount,x=px(t);add('line',{x1:x,x2:x,y1:10,y2:190,stroke:'var(--border)','stroke-dasharray':'3 3'});add('text',{x,y:209,'text-anchor':i===0?'start':i===tickCount?'end':'middle',fill:'var(--muted)','font-size':10}).textContent=new Date(t).toLocaleString('ru-RU',range===1?{hour:'2-digit',minute:'2-digit'}:{day:'2-digit',month:'2-digit',hour:'2-digit',minute:'2-digit'})}
  let segment=[],prev=null;
  const flush=()=>{if(segment.length>1)add('polyline',{points:segment.join(' '),fill:'none',stroke:'var(--accent)','stroke-width':2.5});segment=[]};
  for(const point of telemetry){if(!Number.isFinite(point[key])||(prev&&point.t-prev.t>gap))flush();if(Number.isFinite(point[key])){segment.push(px(point.t)+','+py(point[key]));}prev=point}flush();
  for(const point of data){const dot=add('circle',{cx:px(point.t),cy:py(point[key]),r:data.length>300?1.5:3,fill:'var(--accent)',stroke:'var(--surface)','stroke-width':0.5});add('title',{},dot).textContent=new Date(point.t).toLocaleString('ru-RU')+' · '+(key==='sleep'||key==='remaining'?fmt(point[key]):point[key].toFixed(1)+unit)}
  panel.append(svg);
  addChartInspection(panel, svg, data, title, point => px(point.t), point => py(point[key]),
   point => point[key].toLocaleString('ru-RU', {maximumFractionDigits: 2}) + unit
    + (key === 'w' && Number.isFinite(point.cpu_mhz) ? ' · ' + Math.round(point.cpu_mhz) + ' МГц' : '')
    + (key === 'w' && point.cpu_mode ? ' · ' + point.cpu_mode.split(',').join(' / ') : ''), 10, 190);
  }
 }
 const usage = document.createElement('p');
 const formatWh = value => Number.isFinite(value) ? value.toFixed(2) + ' Вт·ч' : 'нет данных';
 const averageW = batteryUsage?.awake_seconds ? batteryUsage.awake_wh * 3600 / batteryUsage.awake_seconds : null;
 usage.textContent = 'Средняя мощность от батареи в выбранном периоде: ' + (Number.isFinite(averageW) ? averageW.toFixed(2) + ' Вт' : 'нет данных')
  + ' · Расход при работе от батареи: ' + formatWh(batteryUsage?.awake_wh)
  + ' · Потери во сне: ' + formatWh(batteryUsage?.asleep_wh);
 charts.append(usage);
 renderCpuComparison(charts);
 const outages=overviewSection(root,'overview-outages','Отключения сети');
 renderOutageReport(outages);
 renderOutageHistory(outages);
 renderGridTimeline(outages,Number(el('telemetry-range').value));
 const sleep=overviewSection(root,'overview-sleep','Сон и восстановление');
 renderSleepTest(sleep,status);
 renderSleepAnalytics(sleep);
 renderRecoveryHistory(sleep);
 const hardware=overviewSection(root,'overview-hardware','Оборудование');
 renderExtraAnalytics(hardware);
 if(!status.ac_online&&last){const summary=document.createElement('p');summary.className='settings-hint';summary.textContent='Средняя мощность разряда: '+(Number.isFinite(last.draw)?last.draw.toFixed(2)+' Вт':'—')+' · До экономного порога: '+fmt(last.low)+' · До критического порога: '+fmt(last.critical);charts.append(summary)}

}
el('storage-save').onclick=()=>busy('storage-save',async()=>{
 const enabled=el('cfg-hdd_spindown_enabled')?.checked;
 if(enabled===undefined)return;
 if(enabled&&!selectedHdds.length){el('message').textContent='Выберите хотя бы один HDD';return}
 try{const cfg=await request('config');const payload={};for(const [key] of fields)payload[key]=cfg[key];payload.hdd_spindown_enabled=enabled;payload.hdd_disks=selectedHdds;await request('config',payload);el('message').textContent='Настройки HDD сохранены';await refresh()}catch(e){el('message').textContent=e.message}
});
showPanelSections('overview');
checkSession();
