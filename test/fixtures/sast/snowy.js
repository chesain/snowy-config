const cp = require("child_process");
const { execSync } = require("child_process");
function shell(u, re) {
  // ruleid: snowy.js.shell-command-from-string
  cp.exec("ls " + u);
  // ruleid: snowy.js.shell-command-from-string
  execSync(`git log ${u}`);
  // ok: snowy.js.shell-command-from-string
  cp.execFile("ls", [u]);
  // ok: snowy.js.shell-command-from-string
  cp.exec("ls -la");
  // ok: snowy.js.shell-command-from-string
  re.exec(u);
}
function code(s) {
  // ruleid: snowy.js.eval-dynamic
  eval(s);
  // ruleid: snowy.js.eval-dynamic
  const f = new Function("a", s);
  // ok: snowy.js.eval-dynamic
  eval("1 + 1");
}
async function sql(db, id) {
  // ruleid: snowy.js.sql-from-string
  await db.query("SELECT * FROM t WHERE id = " + id);
  // ruleid: snowy.js.sql-from-string
  await db.query(`SELECT * FROM t WHERE id = ${id}`);
  // ok: snowy.js.sql-from-string
  await db.query("SELECT * FROM t WHERE id = $1", [id]);
}
function tls(https) {
  // ruleid: snowy.js.tls-verification-off
  https.request({ host: "x", rejectUnauthorized: false });
  // ruleid: snowy.js.tls-verification-off
  process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";
  // ok: snowy.js.tls-verification-off
  https.request({ host: "x", rejectUnauthorized: true });
}
function html(el, s) {
  // ruleid: snowy.js.html-from-variable
  el.innerHTML = s;
  // ok: snowy.js.html-from-variable
  el.innerHTML = "<b>hi</b>";
  // ok: snowy.js.html-from-variable
  el.textContent = s;
}
