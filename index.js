/**
 * 设备数据直传 —— 客户端扩展
 * 局域网内：发送端 → 接收端 直传 data 数据（谁新谁赢合并）
 * 面板为酒馆同款 inline-drawer 折叠块，挂在扩展设置里。
 */

const toastr = globalThis.toastr;
const API_BASE = '/api/plugins/device-sync';

let csrfToken = null;
async function getCsrf() {
    if (csrfToken && csrfToken !== 'disabled') return csrfToken;
    try {
        const r = await fetch('/csrf-token');
        const j = await r.json();
        csrfToken = j.token || 'disabled';
    } catch {
        csrfToken = 'disabled';
    }
    return csrfToken;
}

async function api(method, route, body) {
    const headers = { 'X-CSRF-Token': await getCsrf() };
    let b;
    if (body !== undefined) {
        headers['Content-Type'] = 'application/json';
        b = JSON.stringify(body);
    }
    const r = await fetch(API_BASE + route, { method, headers, body: b });
    return r.json();
}

let pollTimer = null;

function html() {
    return `
    <div id="device_sync_drawer" class="inline-drawer">
        <div class="inline-drawer-toggle inline-drawer-header">
            <b>设备数据直传</b>
            <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
        </div>
        <div class="inline-drawer-content">
            <div style="padding: 8px 0;">
                <div id="ds_local_ip" style="color:#888;font-size:12px;margin-bottom:10px;">本机地址：检测中…</div>

                <div style="margin-bottom:10px;">
                    <label style="margin-right:14px;"><input type="radio" name="ds_mode" value="send" checked> 发送端（我有数据，发给另一台）</label>
                    <label><input type="radio" name="ds_mode" value="receive"> 接收端（我要收数据）</label>
                </div>

                <div id="ds_send_box">
                    <div style="margin-bottom:6px;">
                        接收端地址 <input id="ds_peer" type="text" placeholder="如 192.168.1.5:8000" style="width:180px;">
                    </div>
                    <div style="margin-bottom:6px;">
                        确认码 <input id="ds_code" type="text" placeholder="4 位数字" maxlength="4" style="width:70px;">
                        <span style="color:#888;font-size:12px;">（接收端界面会显示）</span>
                    </div>
                    <div style="margin-bottom:6px;font-size:12px;color:#888;">
                        <input type="checkbox" id="ds_use_auth"> 接收端开了登录密码
                        <span id="ds_auth_box" style="display:none;">
                            <input id="ds_auth_user" type="text" placeholder="用户名" style="width:90px;">
                            <input id="ds_auth_pass" type="password" placeholder="密码" style="width:90px;">
                        </span>
                    </div>
                    <button id="ds_send_btn" class="menu_button">开始传输</button>
                    <div id="ds_send_status" style="margin-top:8px;font-size:13px;"></div>
                    <div id="ds_bar_bg" style="display:none;height:10px;background:#333;border-radius:5px;margin-top:6px;overflow:hidden;">
                        <div id="ds_bar" style="height:100%;width:0;background:#5a9b5a;transition:width .3s;"></div>
                    </div>
                </div>

                <div id="ds_recv_box" style="display:none;">
                    <button id="ds_gen_btn" class="menu_button">生成确认码</button>
                    <div id="ds_code_display" style="margin:8px 0;font-size:22px;font-weight:bold;letter-spacing:6px;display:none;"></div>
                    <div id="ds_recv_status" style="font-size:13px;color:#888;"></div>
                </div>
            </div>
        </div>
    </div>`;
}

function $(selector) { return globalThis.jQuery(selector); }

async function refreshIp() {
    try {
        const info = await api('GET', '/info');
        $('#ds_local_ip').text(`本机地址：http://${info.ips?.[0] || '未知'}:${location.port || 8000}（发送端填写这个）`);
    } catch {
        $('#ds_local_ip').text('本机地址：无法获取');
    }
}

function pollProgress() {
    clearInterval(pollTimer);
    pollTimer = setInterval(async () => {
        try {
            const p = await api('GET', '/progress');
            if (!p || p.status === 'idle') { stopPoll(); return; }
            const $s = $('#ds_send_status');
            if (p.status === 'done') {
                stopPoll();
                $s.html(`✅ 完成：传输 ${p.result?.transferred ?? 0} 个文件，${fmtBytes(p.result?.bytes ?? 0)}`);
                $('#ds_bar').css('width', '100%');
            } else if (p.status === 'error') {
                stopPoll();
                $s.html(`❌ 失败：${escapeHtml(p.error || '未知错误')}`);
            } else {
                const pct = p.total ? Math.floor(p.done / p.total * 100) : 0;
                $('#ds_bar_bg').show();
                $('#ds_bar').css('width', pct + '%');
                $s.html(`${label(p.status)}：${p.done ?? 0}/${p.total ?? 0} 个文件，已传 ${fmtBytes(p.doneBytes ?? 0)}`);
            }
        } catch (e) {
            stopPoll();
            $('#ds_send_status').html('❌ 轮询失败：' + escapeHtml(e.message));
        }
    }, 1000);
}

function stopPoll() { clearInterval(pollTimer); pollTimer = null; }
function label(s) { return { connecting: '连接中', negotiating: '对比数据', transferring: '传输中', starting: '启动中', done: '完成', error: '出错' }[s] || s; }
function fmtBytes(b) { return b > 1048576 ? (b / 1048576).toFixed(1) + ' MB' : (b > 1024 ? (b / 1024).toFixed(1) + ' KB' : b + ' B'); }
function escapeHtml(s) { return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }

function init() {
    const host = document.getElementById('extensions_settings2') || document.getElementById('extensions_settings');
    if (!host) return;
    const wrap = document.createElement('div');
    wrap.innerHTML = html();
    host.appendChild(wrap);
    refreshIp();

    $('input[name="ds_mode"]').on('change', function () {
        const send = $('input[name="ds_mode"]:checked').val() === 'send';
        $('#ds_send_box').toggle(send);
        $('#ds_recv_box').toggle(!send);
    });
    $('#ds_use_auth').on('change', function () {
        $('#ds_auth_box').toggle(this.checked);
    });

    $('#ds_send_btn').on('click', async function () {
        const peer = $('#ds_peer').val().trim();
        const code = $('#ds_code').val().trim();
        if (!peer || !/^\d{4}$/.test(code)) {
            toastr?.warning?.('填好接收端地址和 4 位确认码', '设备直传');
            return;
        }
        const useAuth = $('#ds_use_auth').prop('checked');
        try {
            const r = await api('POST', '/send', {
                peer,
                code,
                basicUser: useAuth ? $('#ds_auth_user').val().trim() : '',
                basicPass: useAuth ? $('#ds_auth_pass').val() : '',
            });
            if (r.started) {
                $('#ds_send_status').html('传输已开始…');
                $('#ds_bar_bg').show();
                $('#ds_bar').css('width', '0');
                pollProgress();
            } else {
                $('#ds_send_status').html('❌ ' + escapeHtml(r.error || '启动失败'));
            }
        } catch (e) {
            $('#ds_send_status').html('❌ 请求失败：' + escapeHtml(e.message));
        }
    });

    $('#ds_gen_btn').on('click', async function () {
        try {
            const r = await api('POST', '/receiver-code');
            $('#ds_code_display').text(r.code).show();
            $('#ds_recv_status').text('确认码 10 分钟内有效。在发送端填写本机地址和这个码，等待接收。');
        } catch (e) {
            $('#ds_recv_status').text('生成失败：' + e.message);
        }
    });
}

$(init);
