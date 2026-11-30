/* ELKHAWAGA Spatial Mobile OS Widget Enhancer (Read-Only UI enhancement under executive skin) */
(function () {
  function mountMobileLockScreen() {
    var ls = document.getElementById('loginScreen');
    var card = ls ? ls.querySelector('.login-card') : null;
    if (!ls || !card || document.getElementById('mobSpLockHero')) return;

    var rings = document.createElement('div');
    rings.className = 'mob-sp-lock-rings mob-spatial-only';
    rings.innerHTML = '<div class="r1"></div><div class="r2"></div>';
    ls.insertBefore(rings, ls.firstChild);

    var hero = document.createElement('div');
    hero.id = 'mobSpLockHero';
    hero.className = 'mob-sp-lock-hero mob-spatial-only';
    hero.innerHTML =
      '<div class="mob-sp-lock-pill" dir="ltr">🛡️ ELKHAWAGA SPATIAL MOBILE</div>' +
      '<div class="mob-sp-lock-time" id="mobSpLockClock" dir="ltr">--:--</div>' +
      '<div class="mob-sp-lock-date" id="mobSpLockDate">--</div>';
    ls.insertBefore(hero, card);

    var foot = document.createElement('div');
    foot.className = 'mob-sp-lock-foot mob-spatial-only';
    foot.innerHTML = '© شركة الخواجة (ELKHAWAGA) · بوابة الإدارة المشفّرة';
    ls.appendChild(foot);

    syncMobileLockClock();
  }

  function syncMobileLockClock() {
    var now = new Date();
    var c = document.getElementById('mobSpLockClock');
    if (c) c.textContent = now.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', hour12: false });
    var d = document.getElementById('mobSpLockDate');
    if (d) {
      try {
        d.textContent = now.toLocaleDateString('ar-EG', { weekday: 'long', day: 'numeric', month: 'long' });
      } catch (e) {
        d.textContent = now.toDateString();
      }
    }
  }

  function mountMobileRadar() {
    var home = document.getElementById('tab-home');
    if (!home || document.getElementById('mobSpatialRadarWidget')) return;
    var box = document.createElement('div');
    box.id = 'mobSpatialRadarWidget';
    box.className = 'mob-sp-radar-card mob-spatial-only';
    box.innerHTML =
      '<div class="mob-sp-radar"><div class="mob-sp-sweep"></div></div>' +
      '<div style="flex:1;min-width:0;">' +
        '<div style="font-size:11px;font-weight:800;color:#EAC089;letter-spacing:0.04em;" dir="ltr">ELKHAWAGA SPATIAL OS</div>' +
        '<div style="font-size:15px;font-weight:900;color:#F4FBF9;margin:2px 0 4px;">رادار الشبكة وأمن الفروع</div>' +
        '<div id="mobSpRadarSummary" style="font-size:12px;color:#98B0A9;font-weight:700;">🛡️ حماية USB والـ DLP والبث المباشر نشطة</div>' +
      '</div>';
    home.insertBefore(box, home.firstChild);
  }

  function syncMobileRadar() {
    var sum = document.getElementById('mobSpRadarSummary');
    if (!sum) return;
    var on = (document.getElementById('devKpiOnline') || {}).textContent || '0';
    var bl = (document.getElementById('devKpiBlocked') || {}).textContent || '0';
    sum.textContent = '🟢 ' + on + ' جهاز متصل · 🔒 ' + bl + ' مقفول · درع USB نشط';
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', function () {
      mountMobileLockScreen();
      mountMobileRadar();
      setInterval(function () { syncMobileRadar(); syncMobileLockClock(); }, 2500);
    });
  } else {
    mountMobileLockScreen();
    mountMobileRadar();
    setInterval(function () { syncMobileRadar(); syncMobileLockClock(); }, 2500);
  }
})();
