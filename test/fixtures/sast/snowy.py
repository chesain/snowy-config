import os, pickle, subprocess, yaml, requests
def shell(u):
    # ruleid: snowy.py.shell-command-from-string
    subprocess.call("ls " + u, shell=True)
    # ruleid: snowy.py.shell-command-from-string
    os.system(f"rm {u}")
    # ok: snowy.py.shell-command-from-string
    subprocess.call(["ls", u])
    # ok: snowy.py.shell-command-from-string
    os.system("ls -la")
def code(s):
    # ruleid: snowy.py.eval-dynamic
    eval(s)
    # ok: snowy.py.eval-dynamic
    eval("1 + 1")
def load(data, text):
    # ruleid: snowy.py.unsafe-deserialization
    pickle.loads(data)
    # ruleid: snowy.py.unsafe-deserialization
    yaml.load(text)
    # ok: snowy.py.unsafe-deserialization
    yaml.load(text, Loader=yaml.SafeLoader)
    # ok: snowy.py.unsafe-deserialization
    yaml.safe_load(text)
def sql(cur, uid):
    # ruleid: snowy.py.sql-from-string
    cur.execute(f"SELECT * FROM t WHERE id = {uid}")
    # ruleid: snowy.py.sql-from-string
    cur.execute("SELECT * FROM t WHERE id = %s" % uid)
    # ok: snowy.py.sql-from-string
    cur.execute("SELECT * FROM t WHERE id = %s", (uid,))
def tls(url):
    # ruleid: snowy.py.tls-verification-off
    requests.get(url, verify=False)
    # ok: snowy.py.tls-verification-off
    requests.get(url)
def app(flask_app):
    # ruleid: snowy.py.flask-debug
    flask_app.run(debug=True)
    # ok: snowy.py.flask-debug
    flask_app.run()
