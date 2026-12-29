const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '.env'), override: true });
const express = require('express');
const bodyParser = require('body-parser');
const jwt = require('jsonwebtoken');
const cookieParser = require('cookie-parser');
const crypto = require('crypto');
const mysql = require('mysql2/promise');
const fs = require('fs');
const redis = require('redis');

const app = express();

app.use(express.urlencoded({ extended: true }));
app.use(bodyParser.urlencoded({ extended: false }));
app.use(cookieParser());

const pool = mysql.createPool({
  host: process.env.DB_HOST || 'localhost',
  user: process.env.DB_USER || 'root',
  password: process.env.DB_PASS || '',
  database: process.env.DB_NAME || 'authen',
  waitForConnections: true,
  connectionLimit: 10,
  queueLimit: 0
});

const pool_comcenter = mysql.createPool({
  host: process.env.DB_COMCENTER_HOST,
  user: process.env.DB_COMCENTER_USER,
  password: process.env.DB_COMCENTER_PASSWORD,
  database: "teamcom3_pis",
  charset: 'tis620',
  waitForConnections: true,
  connectionLimit: 10,
  queueLimit: 0
});

const pool_authen = mysql.createPool({
  host: process.env.DB_HOST || '10.10.10.17',
  user: process.env.DB_USER || 'authen',
  password: process.env.DB_PASS || '',
  database: process.env.DB_AUTHEN_NAME || 'authen',
  waitForConnections: true,
  connectionLimit: 10,
  queueLimit: 0
});

const redisClient = redis.createClient({
  socket: {
    host: process.env.REDIS_HOST || '127.0.0.1',
    port: process.env.REDIS_PORT || 6379,
    keepAlive: 5000,
    reconnectStrategy: (retries) => Math.min(retries * 100, 3000)
  },
  password: process.env.REDIS_PASS || undefined
});
redisClient.on('error', (err) => console.error('❌ Redis Client Error:', err.message));
redisClient.on('reconnecting', () => console.log('🔄 Redis reconnecting...'));
redisClient.on('ready', () => console.log('✅ Redis connected and ready'));
redisClient.connect().catch((err) => console.error('❌ Redis initial connect failed:', err.message));

const JWT_SECRET = process.env.JWT_SECRET;
const TOKEN_EXP = process.env.TOKEN_EXP || '24h';
const MOPH_TIMEOUT_MS = parseInt(process.env.MOPH_TIMEOUT_MS, 10) || 20000;


async function saveLoginLog(username, ip, userAgent, status, errorMessage = null, subdomain = null) {
  try {
    const query = `
      INSERT INTO authen_logs (username, ip_address, subdomain, user_agent, status, error_message)
      VALUES (?, ?, ?, ?, ?, ?)
    `;
    await pool.execute(query, [username, ip, subdomain, userAgent, status, errorMessage]);
  } catch (err) {
    console.error('❌ Database Log Error:', err.message);
  }
}


async function sendMophAlert(cid, text, html, appPushText) {
  const startTime = Date.now();
  try {
    const safeCid = String(cid).trim();
    const payload = {
      cid: [safeCid],
      messages: [{ text: text, type: "text" }],
      message_title: "แจ้งเตือนการเข้าสู่ระบบ RBH",
      message_html: html,
      message_text: appPushText,
      message_type: "HPT"
    };

    const response = await fetch(process.env.MOPH_API_URL, {
      method: 'POST',
      headers: {
        'client-key': process.env.MOPH_CLIENT_KEY,
        'secret-key': process.env.MOPH_SECRET_KEY,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(MOPH_TIMEOUT_MS)
    });

    const elapsed = Date.now() - startTime;
    const responseText = await response.text();
    let data = {};
    try {
      data = JSON.parse(responseText);
    } catch (parseErr) {
      console.error(`⚠️ MOPH Alert API returned non-JSON [HTTP ${response.status}, ${elapsed}ms]:`, responseText.substring(0, 250));
      return { success: false, timedOut: false, data: {} };
    }

    console.log(`📬 MOPH Alert Response [CID: ${safeCid}, HTTP ${response.status}, ${elapsed}ms]:`, JSON.stringify(data));
    return { success: response.ok, timedOut: false, data };
  } catch (err) {
    const elapsed = Date.now() - startTime;
    const isTimeout = err.name === 'TimeoutError' || err.name === 'AbortError' || String(err.message || '').toLowerCase().includes('timeout');
    console.error(`❌ MOPH Alert failed${isTimeout ? ` (Timeout after ${elapsed}ms / limit ${MOPH_TIMEOUT_MS}ms)` : ` (${elapsed}ms)`}:`, err.message);
    return { success: false, timedOut: isTimeout, data: {} };
  }
}

function parseMophAlertSuccess(alertRes) {
  let has_moph_app = false;
  let has_moph_line = false;
  if (alertRes && alertRes.success && alertRes.data) {
    const appMsg = String(alertRes.data.app_message || '').toLowerCase();
    const lineMsg = String(alertRes.data.line_message || '').toLowerCase();
    has_moph_app = appMsg.includes('success');
    has_moph_line = lineMsg.includes('success');

    if (!has_moph_app && !has_moph_line) {
      const summarySuccess = alertRes.data.summary && Number(alertRes.data.summary.success) > 0;
      const resultsSuccess = Array.isArray(alertRes.data.results) &&
        alertRes.data.results.some((r) => String(r.status || '').toLowerCase() === 'success');
      if (summarySuccess || resultsSuccess) {
        has_moph_line = true;
      }
    }
  }
  return {
    has_moph_app,
    has_moph_line,
    hasMoph: has_moph_app || has_moph_line,
    timedOut: Boolean(alertRes && alertRes.timedOut)
  };
}

async function sendLineRBHC(lineid, text) {
  try {
    const token = (process.env.RBHC_LINE_TOKEN || '').trim().replace(/^['"]|['"]$/g, '');
    if (!lineid || !token) {
      console.warn(`⚠️ sendLineRBHC: ${!lineid ? 'lineid is empty' : 'RBHC_LINE_TOKEN is missing'}`);
      return { success: false, error: 'No lineid or LINE token' };
    }

    const apiUrl = (process.env.LINE_API_URL || 'https://api.line.me/v2/bot/message/push').trim().replace(/^['"]|['"]$/g, '');
    const bodyData = {
      to: String(lineid).trim(),
      messages: [
        {
          type: 'text',
          text: text
        }
      ]
    };

    const response = await fetch(apiUrl, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${token}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(bodyData),
      signal: AbortSignal.timeout(8000)
    });

    const data = await response.json().catch(() => ({}));
    if (response.ok) {
      console.log(`📬 LINE Push success [LineID: ${lineid}]:`, data);
      return { success: true, data };
    } else {
      console.error(`❌ LINE Push failed [LineID: ${lineid}, HTTP ${response.status}]:`, data);
      return { success: false, error: data };
    }
  } catch (err) {
    console.error(`❌ LINE Push error [LineID: ${lineid}]:`, err.message);
    return { success: false, error: err.message };
  }
}

function checkLineBackupEnabled() {
  const flag = (process.env.ENABLE_LINE_BACKUP || process.env.LINE_BACKUP_ENABLED || process.env.LINE_BACKUP || '').trim().toLowerCase().replace(/^['"]|['"]$/g, '');
  if (flag === 'false' || flag === '0' || flag === 'off' || flag === 'no') {
    return false;
  }
  if (flag === 'true' || flag === '1' || flag === 'on' || flag === 'yes') {
    return true;
  }
  // Default: if RBHC_LINE_TOKEN exists, enable backup automatically unless explicitly disabled
  const token = (process.env.RBHC_LINE_TOKEN || '').trim().replace(/^['"]|['"]$/g, '');
  return Boolean(token);
}

// ====================
// Login Page (Modern Blue & Deep Navy - Perfectly Centered Grid)
// ====================
function renderOtpPage(res, token, decoded, errorMessage = '', successMessage = '') {
  try {
    const templatePath = path.join(__dirname, 'views', 'otp.html');
    let html = fs.readFileSync(templatePath, 'utf8');

    const isLineBackupEnabled = checkLineBackupEnabled();

    if (decoded.noMoph) {
      const blockedMsg = isLineBackupEnabled
        ? 'ไม่สามารถส่ง OTP ได้ เนื่องจากไม่พบการลงทะเบียนหมอพร้อม หรือ LINE RBH Connext'
        : 'ไม่สามารถส่ง OTP ไปยัง Line หมอพร้อมได้ กรุณา Add line หมอพร้อมและ Login ให้เรียบร้อย';
      const blockedHtml = `
        <h2>ไม่สามารถเข้าสู่ระบบได้</h2>
        <div class="user-info">ชื่อผู้ใช้งาน: <strong>${decoded.fullname || decoded.user}</strong></div>
        <div class="error-box">
          ${blockedMsg}
        </div>
        <a href="/rbhlogin" class="btn-back">กลับไปหน้าเข้าสู่ระบบ</a>
      `;
      html = html.replace('{{blockedView}}', blockedHtml);
      html = html.replace('{{otpFormView}}', '');
    } else {
      html = html.replace('{{blockedView}}', '');

      let errorHtml = errorMessage ? `<div class="error-box">${errorMessage}</div>` : '';
      let successHtml = successMessage ? `<div class="success-box">${successMessage}</div>` : '';

      const channelNotice = decoded.sent_via_line_backup
        ? 'ระบบได้ส่งรหัส OTP ไปยัง LINE RBH Connext ของท่านแล้ว (ระบบสำรอง)'
        : decoded.moph_timeout
          ? 'ระบบหมอพร้อมตอบกลับช้ากว่าปกติ หากท่านได้รับรหัส OTP ทางหมอพร้อมแล้ว สามารถกรอกเพื่อยืนยันได้ทันที หรือกดขอรหัสใหม่'
          : 'ระบบได้ส่งรหัส OTP ไปยังหมอพร้อมของท่านแล้ว';

      const formHtml = `
        <h2>ยืนยันรหัส OTP</h2>
        <div class="subtitle">${channelNotice}</div>
        
        <div class="ref-badge">
          รหัสอ้างอิง (Ref): <strong>${decoded.ref}</strong>
        </div>

        <div class="user-info">ผู้ใช้งาน: <strong>${decoded.fullname || decoded.user}</strong></div>

        ${errorHtml}
        ${successHtml}

        <form id="otpForm" method="post" action="/rbhlogin">
          <input type="hidden" name="action" value="otp-verify">
          <input type="hidden" name="token" value="${token}">
          <input type="hidden" id="fullOtpInput" name="otp" value="">

          <div class="otp-inputs">
            <input type="text" inputmode="numeric" maxlength="1" class="otp-digit" pattern="[0-9]" required autocomplete="off" />
            <input type="text" inputmode="numeric" maxlength="1" class="otp-digit" pattern="[0-9]" required autocomplete="off" />
            <input type="text" inputmode="numeric" maxlength="1" class="otp-digit" pattern="[0-9]" required autocomplete="off" />
            <input type="text" inputmode="numeric" maxlength="1" class="otp-digit" pattern="[0-9]" required autocomplete="off" />
            <input type="text" inputmode="numeric" maxlength="1" class="otp-digit" pattern="[0-9]" required autocomplete="off" />
            <input type="text" inputmode="numeric" maxlength="1" class="otp-digit" pattern="[0-9]" required autocomplete="off" />
          </div>

          <button type="submit" class="btn-submit">ยืนยันรหัส OTP</button>
        </form>

        <form method="post" action="/rbhlogin">
          <input type="hidden" name="action" value="otp-resend">
          <input type="hidden" name="token" value="${token}">
          <button type="submit" id="resendBtn" class="btn-resend" disabled>
            ขอรหัส OTP อีกครั้ง<span id="resendTimer"> (60s)</span>
          </button>
        </form>
      `;
      html = html.replace('{{otpFormView}}', formHtml);
    }

    return res.send(html);
  } catch (err) {
    console.error('Error rendering OTP page:', err);
    return res.redirect('/rbhlogin?error=failed');
  }
}

// ====================
// Login Page & OTP Verification Page
// ====================
app.get(['/rbhlogin', '/rbhlogin/otp'], (req, res) => {
  if (req.query.action === 'otp-status' || req.path === '/rbhlogin/otp') {
    const token = req.query.token;
    if (!token) return res.redirect('/rbhlogin');

    try {
      const decoded = jwt.verify(token, JWT_SECRET);
      let successMsg = '';
      if (req.query.resend === 'success') {
        successMsg = decoded.sent_via_line_backup
          ? 'ส่งรหัส OTP ใหม่ไปยัง LINE RBH Connext แล้ว (ระบบสำรอง)'
          : decoded.moph_timeout
            ? 'ส่งคำขอรหัส OTP ใหม่แล้ว (หมอพร้อมตอบกลับช้ากว่าปกติ กรุณาตรวจสอบข้อความในหมอพร้อม)'
            : 'ส่งรหัส OTP ใหม่ไปยังหมอพร้อมแล้ว';
      }
      return renderOtpPage(res, token, decoded, '', successMsg);
    } catch (err) {
      console.error('Error in OTP page GET:', err.message);
      return res.redirect('/rbhlogin?error=failed');
    }
  }

  const redirect = req.query.redirect || '/';
  const errorType = req.query.error; // ดึงประเภทของ error มาเช็ค
  
  // สร้างข้อความแจ้งเตือนตามความเหมาะสม
  let errorMessage = '';
  if (errorType === 'failed') {
    errorMessage = '<div class="error">เข้าสู่ระบบไม่สำเร็จ กรุณาตรวจสอบ Username และ Password ของ RBH CONNEXT</div>';
  } else if (errorType === 'locked') {
    errorMessage = '<div class="error">ระงับการใช้งานชั่วคราว! เนื่องจากลองรหัสผ่านผิดเกินกำหนด (กรุณารอ 15 นาที)</div>';
  } else if (errorType === 'inactive') {
    errorMessage = '<div class="error">User นี้ถูกระงับการใช้งาน</div>';
  } else if (errorType === 'system') {
    errorMessage = '<div class="error">ระบบขัดข้องชั่วคราว ไม่สามารถติดต่อเซิร์ฟเวอร์ยืนยันตัวตนได้ กรุณาลองใหม่อีกครั้ง</div>';
  }

  try {
    const templatePath = path.join(__dirname, 'views', 'login.html');
    let html = fs.readFileSync(templatePath, 'utf8');
    
    html = html.replace('{{errorMessage}}', errorMessage);
    html = html.replace('{{redirect}}', encodeURIComponent(redirect));
    html = html.replace('{{year}}', (new Date()).getFullYear());
    
    res.send(html);
  } catch (error) {
    console.error('Error reading HTML template:', error);
    res.status(500).send('Internal Server Error');
  }
});

// ====================
// Login Handler (RADIUS & OTP verify/resend)
// ====================
app.post(['/rbhlogin', '/rbhlogin/otp'], async (req, res) => {
  let ipAddress = req.headers['x-forwarded-for'] || req.socket.remoteAddress;
  if (ipAddress && ipAddress.includes(',')) {
    ipAddress = ipAddress.split(',')[0].trim();
  }
  const userAgent = req.headers['user-agent'] || 'Unknown';
  const host = req.headers['x-original-host'] || req.headers.host || '';
  const subdomain = host.split('.')[0] || null;

  // Case 1: OTP Verification
  if (req.body.action === 'otp-verify') {
    const { token, otp } = req.body;
    if (!token) return res.redirect('/rbhlogin');

    try {
      const decoded = jwt.verify(token, JWT_SECRET);
      if (decoded.noMoph) return res.redirect('/rbhlogin');

      let cachedOtp = null;
      try {
        if (redisClient.isOpen) {
          cachedOtp = await redisClient.get(`otp:${decoded.user}`);
        }
      } catch (redisErr) {
        console.error('Redis get error:', redisErr.message);
      }

      if (!cachedOtp || String(cachedOtp).trim() !== String(otp).trim()) {
        await saveLoginLog(decoded.user, ipAddress, userAgent, 'FAILED', 'Invalid or expired OTP', subdomain);
        return renderOtpPage(res, token, decoded, 'รหัส OTP ไม่ถูกต้องหรือหมดอายุ');
      }

      // Correct OTP -> Delete from Redis
      try {
        if (redisClient.isOpen) {
          await redisClient.del(`otp:${decoded.user}`);
        }
      } catch (delErr) {
        console.error('Redis del error:', delErr.message);
      }

      // Log to DB
      await saveLoginLog(decoded.user, ipAddress, userAgent, 'SUCCESS', null, subdomain);
      
      // Issue real token
      const realToken = jwt.sign({
        user: decoded.user,
        fullname: decoded.fullname,
        cid: decoded.cid,
        department: decoded.department || null,
        department_code: decoded.department_code || null,
        user_type: decoded.user_type || 'internal'
      }, JWT_SECRET, { expiresIn: TOKEN_EXP });
      res.cookie('rbh-auth', realToken, { 
        httpOnly: true,
        domain: process.env.COOKIE_DOMAIN || '.rajburi.org', 
        secure: true,           
        sameSite: 'lax'         
      });
      
      return res.redirect(decoded.redirect || '/');
    } catch (err) {
      return res.redirect('/rbhlogin?error=failed');
    }
  }

  // Case 2: OTP Resend
  if (req.body.action === 'otp-resend') {
    const { token } = req.body;
    if (!token) return res.redirect('/rbhlogin');

    try {
      const decoded = jwt.verify(token, JWT_SECRET);
      if (decoded.noMoph) return res.redirect('/rbhlogin');

      const newOtp = Math.floor(100000 + Math.random() * 900000).toString(); // 6 digits
      const newRef = Math.random().toString(36).substring(2, 8).toUpperCase(); // 6 chars

      try {
        if (redisClient.isOpen) {
          await redisClient.setEx(`otp:${decoded.user}`, 300, newOtp); // 5 mins
        }
      } catch (redisErr) {
        console.error('Redis setEx error:', redisErr.message);
      }

      const isLineBackupEnabled = checkLineBackupEnabled();
      let sent_via_line_backup = decoded.sent_via_line_backup || false;

      const msgText = `รหัส OTP ของคุณคือ ${newOtp}\n(Ref: ${newRef})\nRatchaburi Hospital`;
      const msgHtml = `<div>รหัส OTP ของคุณคือ <b>${newOtp}</b><br>Ref: ${newRef}<br></div>`;
      const appPushText = `รหัส OTP ของคุณคือ ${newOtp}`;

      let mophSuccess = false;
      let mophTimedOut = false;
      let moph_timeout = false;
      if (decoded.cid && !sent_via_line_backup) {
        const alertRes = await sendMophAlert(decoded.cid, msgText, msgHtml, appPushText);
        const mophResult = parseMophAlertSuccess(alertRes);
        mophSuccess = mophResult.hasMoph;
        mophTimedOut = mophResult.timedOut;
      }

      if (!mophSuccess && isLineBackupEnabled && decoded.lineid) {
        const lineRes = await sendLineRBHC(decoded.lineid, msgText);
        if (lineRes.success) {
          sent_via_line_backup = true;
          await saveLoginLog(decoded.user, ipAddress, userAgent, 'OTP_SENT', 'OTP resent via LINE (Backup)', subdomain);
        }
      } else if (mophSuccess) {
        await saveLoginLog(decoded.user, ipAddress, userAgent, 'OTP_SENT', 'OTP resent', subdomain);
      } else if (!sent_via_line_backup && mophTimedOut) {
        moph_timeout = true;
        await saveLoginLog(decoded.user, ipAddress, userAgent, 'OTP_SENT', `OTP resent (MOPH timeout ${MOPH_TIMEOUT_MS}ms)`, subdomain);
      }

      const newTempToken = jwt.sign({
        user: decoded.user,
        fullname: decoded.fullname,
        lineid: decoded.lineid,
        department: decoded.department || null,
        department_code: decoded.department_code || null,
        user_type: decoded.user_type || 'internal',
        has_line_rbh: decoded.has_line_rbh,
        has_moph_app: decoded.has_moph_app,
        has_moph_line: decoded.has_moph_line,
        sent_via_line_backup: sent_via_line_backup,
        moph_timeout: moph_timeout,
        cid: decoded.cid,
        noMoph: false,
        ref: newRef,
        redirect: decoded.redirect
      }, JWT_SECRET, { expiresIn: '5m' });

      return res.redirect(`/rbhlogin?action=otp-status&token=${newTempToken}&resend=success`);
    } catch (err) {
      return res.redirect('/rbhlogin?error=failed');
    }
  }

  // Case 3: Initial Username & Password verification (teamcom3_pis.users first, then authen.out_hospital_users)
  const { username, password, redirect: bodyRedirect } = req.body;
  const redirect = bodyRedirect || req.query.redirect || '/';
  
  const MAX_FAILED_ATTEMPTS = parseInt(process.env.MAX_FAILED_ATTEMPTS) || 5;
  const LOCK_WINDOW_MINUTES = parseInt(process.env.LOCK_WINDOW_MINUTES) || 15;

  try {
    // 1. ตรวจสอบสถานะการโดนแบนจากฐานข้อมูล
    const checkQuery = `
      SELECT COUNT(*) AS fail_count 
      FROM authen_logs 
      WHERE ip_address = ? 
        AND status = 'FAILED' 
        AND created_at >= DATE_SUB(NOW(), INTERVAL ? MINUTE)
    `;
    const [rows] = await pool.execute(checkQuery, [ipAddress, LOCK_WINDOW_MINUTES]);
    const failCount = rows[0].fail_count;

    if (failCount >= MAX_FAILED_ATTEMPTS) {
      await saveLoginLog(username, ipAddress, userAgent, 'LOCKED', 'IP is blocked due to excessive failed attempts', subdomain);
      return res.redirect(`/rbhlogin?error=locked&redirect=${encodeURIComponent(redirect)}`);
    }

    // 2. ตรวจสอบ Username และ Password (MD5)
    const rawPassword = password || '';
    const md5Password = crypto.createHash('md5').update(rawPassword).digest('hex').toLowerCase();

    let authenticatedUser = null;

    // 2.1 ตรวจสอบจาก teamcom3_pis.users ก่อน
    try {
      const [pisRows] = await pool_comcenter.execute(
        'SELECT id, username, password, fullname, userId AS lineid, cid, active FROM users WHERE username = ?',
        [username]
      );

      if (pisRows.length > 0) {
        const u = pisRows[0];
        const storedPw = (u.password || '').trim().toLowerCase();
        if (storedPw === md5Password || u.password === rawPassword) {
          authenticatedUser = {
            id: u.id,
            username: u.username,
            fullname: u.fullname || '',
            cid: u.cid ? String(u.cid).trim() : '',
            lineid: u.lineid || null,
            department: 'โรงพยาบาลราชบุรี',
            department_code: '10677',
            active: u.active === 1 || u.active === '1' || u.active === true,
            user_type: 'internal'
          };
        }
      }
    } catch (dbErr) {
      console.error('❌ Error checking teamcom3_pis.users:', dbErr.message);
    }

    // 2.2 ถ้าไม่เจอ ให้ตรวจสอบจาก authen.out_hospital_users
    if (!authenticatedUser) {
      try {
        const [outRows] = await pool_authen.execute(
          'SELECT id, username, password, fullname, cid, department, department_code, active FROM out_hospital_users WHERE username = ?',
          [username]
        );

        if (outRows.length > 0) {
          const u = outRows[0];
          const storedPw = (u.password || '').trim().toLowerCase();
          if (storedPw === md5Password || u.password === rawPassword) {
            authenticatedUser = {
              id: u.id,
              username: u.username,
              fullname: u.fullname || '',
              cid: u.cid ? String(u.cid).trim() : '',
              lineid: null,
              department: u.department || null,
              department_code: u.department_code || null,
              active: u.active === 1 || u.active === '1' || u.active === true,
              user_type: 'external'
            };
          }
        }
      } catch (dbErr) {
        console.error('❌ Error checking authen.out_hospital_users:', dbErr.message);
      }
    }

    // 3. จัดการผลลัพธ์การตรวจสอบสิทธิ์
    if (authenticatedUser) {
      // ตรวจสอบสถานะ active
      if (!authenticatedUser.active) {
        await saveLoginLog(username, ipAddress, userAgent, 'INACTIVE', `User is suspended/inactive [${authenticatedUser.user_type}]`, subdomain);
        return res.redirect(`/rbhlogin?error=inactive&redirect=${encodeURIComponent(redirect)}`);
      }

      const { cid, lineid, fullname, department, department_code, user_type } = authenticatedUser;

      // Generate OTP and Ref
      const otp = Math.floor(100000 + Math.random() * 900000).toString(); // 6 digits
      const ref = Math.random().toString(36).substring(2, 8).toUpperCase(); // 6 chars

      let has_moph_app = false;
      let has_moph_line = false;
      let hasMoph = false;
      let mophTimedOut = false;
      const has_line_rbh = !!lineid;

      const msgText = `รหัส OTP ของคุณคือ ${otp}\n(Ref: ${ref})\nRatchaburi Hospital`;
      const msgHtml = `<div>รหัส OTP ของคุณคือ <b>${otp}</b><br>Ref: ${ref}<br></div>`;
      const appPushText = `รหัส OTP ของคุณคือ ${otp} (Ref: ${ref})`;

      if (cid) {
        const alertRes = await sendMophAlert(cid, msgText, msgHtml, appPushText);
        const mophResult = parseMophAlertSuccess(alertRes);
        has_moph_app = mophResult.has_moph_app;
        has_moph_line = mophResult.has_moph_line;
        hasMoph = mophResult.hasMoph;
        mophTimedOut = mophResult.timedOut;
      }

      const isLineBackupEnabled = checkLineBackupEnabled();
      let sent_via_line_backup = false;

      console.log(`[AUTH-FLOW] User: ${username} (${user_type}), CID: ${cid || 'none'}, LineID: ${lineid || 'none'}, MOPH hasMoph: ${hasMoph}, timedOut: ${mophTimedOut}, isLineBackupEnabled: ${isLineBackupEnabled}`);

      // ระบบสำรอง (Backup): ถ้าส่ง MOPH ไม่ได้ (ระบบล่ม หรือไม่มี MOPH) และเปิดใช้งาน LINE Backup
      if (!hasMoph && isLineBackupEnabled) {
        if (lineid) {
          console.log(`⚠️ MOPH failed or not registered for ${username}. Falling back to LINE Backup (LineID: ${lineid})...`);
          const lineRes = await sendLineRBHC(lineid, msgText);
          if (lineRes.success) {
            sent_via_line_backup = true;
          } else {
            console.error(`❌ LINE Backup push failed for ${username}:`, lineRes.error);
          }
        } else {
          console.warn(`⚠️ User ${username} does not have lineid registered. Cannot send LINE backup.`);
        }
      }

      const moph_timeout = !hasMoph && !sent_via_line_backup && mophTimedOut;
      const canProceed = hasMoph || sent_via_line_backup || moph_timeout;
      const noMoph = !canProceed;

      if (noMoph) {
        const noMophMsg = isLineBackupEnabled ? 'No MOPH App/Line & LINE Backup unavailable' : 'No MOPH App/Line';
        await saveLoginLog(username, ipAddress, userAgent, 'NO_MOPH', noMophMsg, subdomain);
      } else {
        if (sent_via_line_backup) {
          await saveLoginLog(username, ipAddress, userAgent, 'OTP_SENT', `OTP sent via LINE (Backup) [${user_type}]`, subdomain);
        } else if (moph_timeout) {
          await saveLoginLog(username, ipAddress, userAgent, 'OTP_SENT', `MOPH API timeout (${MOPH_TIMEOUT_MS}ms) - OTP saved [${user_type}]`, subdomain);
        } else {
          const mophDetails = `OTP sent (App: ${has_moph_app ? 'Yes' : 'No'}, Line: ${has_moph_line ? 'Yes' : 'No'}) [${user_type}]`;
          await saveLoginLog(username, ipAddress, userAgent, 'OTP_SENT', mophDetails, subdomain);
        }

        try {
          if (redisClient.isOpen) {
            await redisClient.setEx(`otp:${username}`, 300, otp); // 5 mins
          }
        } catch (redisErr) {
          console.error('❌ Redis setEx error:', redisErr.message);
        }
      }

      // Issue temporary token to pass state to the OTP verification screen
      const tempToken = jwt.sign({ 
        user: username, 
        fullname, 
        lineid,
        department,
        department_code,
        user_type,
        has_line_rbh, 
        has_moph_app, 
        has_moph_line, 
        sent_via_line_backup,
        moph_timeout,
        cid,
        noMoph,
        ref,
        redirect 
      }, JWT_SECRET, { expiresIn: '5m' });

      return res.redirect(`/rbhlogin?action=otp-status&token=${tempToken}`);

    } else {
      const remainingAttempts = MAX_FAILED_ATTEMPTS - (failCount + 1);
      await saveLoginLog(username, ipAddress, userAgent, 'FAILED', 'Invalid username or password', subdomain);

      if (remainingAttempts <= 0) {
        return res.redirect(`/rbhlogin?error=locked&redirect=${encodeURIComponent(redirect)}`);
      } else {
        return res.redirect(`/rbhlogin?error=failed&redirect=${encodeURIComponent(redirect)}`);
      }
    }

  } catch (error) {
    console.error('Auth Flow Error:', error);
    await saveLoginLog(username, ipAddress, userAgent, 'SYSTEM_ERROR', `System error: ${error.message}`, subdomain);
    return res.redirect(`/rbhlogin?error=system&redirect=${encodeURIComponent(redirect)}`);
  }
});



// ====================
// Verify Token (สำหรับ Nginx /auth)
// ====================
app.get('/verify', (req, res) => {
  const token = req.cookies['rbh-auth'] || (req.headers.authorization || '').replace('Bearer ', '');
  if (!token) return res.status(401).send('No token');

  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    res.status(200).send('OK');
  } catch (err) {
    res.status(401).send('Invalid token');
  }
});

const PORT = process.env.PORT || 8080;
app.listen(PORT, () => {
  console.log(`🚀 Auth server listening on port ${PORT}`);
  console.log(`📱 LINE Backup Enabled: ${checkLineBackupEnabled() ? 'YES' : 'NO'}`);
  console.log(`🔑 RBHC Token Present: ${Boolean((process.env.RBHC_LINE_TOKEN || '').trim()) ? 'YES' : 'NO'}`);
  console.log(`⏱️ MOPH API Timeout: ${MOPH_TIMEOUT_MS}ms`);
});