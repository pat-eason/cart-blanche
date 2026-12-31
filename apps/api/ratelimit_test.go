package main

import (
	"database/sql"
	"database/sql/driver"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"golang.org/x/crypto/bcrypt"
)

func TestGuardLocksOutKey(t *testing.T) {
	g := newGuard(time.Minute, 3, 0)
	for i := 0; i < 3; i++ {
		if ok, _ := g.take("a"); !ok {
			t.Fatalf("locked early at %d", i)
		}
	}
	if ok, wait := g.take("a"); ok || wait <= 0 || wait > time.Minute {
		t.Fatalf("expected lockout, got ok=%v wait=%v", ok, wait)
	}
	if ok, _ := g.take("b"); !ok {
		t.Fatal("other key should be unaffected")
	}
}

func TestGuardGlobalCeiling(t *testing.T) {
	g := newGuard(time.Minute, 100, 3)
	for _, k := range []string{"a", "b", "c"} {
		g.take(k)
	}
	if ok, _ := g.take("d"); ok {
		t.Fatal("expected global lockout")
	}
}

func TestGuardWindowExpires(t *testing.T) {
	g := newGuard(20*time.Millisecond, 1, 1)
	g.take("a")
	if ok, _ := g.take("a"); ok {
		t.Fatal("expected lockout")
	}
	time.Sleep(30 * time.Millisecond)
	if ok, _ := g.take("a"); !ok {
		t.Fatal("expected a fresh window")
	}
}

func TestGuardRefundKeepsEarlierFailures(t *testing.T) {
	g := newGuard(time.Minute, 2, 0)
	g.take("a") // failure
	g.take("a") // success
	g.refund("a")
	if ok, _ := g.take("a"); !ok {
		t.Fatal("refunded attempt should be available")
	}
	if ok, _ := g.take("a"); ok {
		t.Fatal("earlier failure should still count")
	}
}

func TestGuardParallel(t *testing.T) {
	g := newGuard(time.Minute, 5, 0)
	var n atomic.Int32
	var wg sync.WaitGroup
	for i := 0; i < 100; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if ok, _ := g.take("a"); ok {
				n.Add(1)
			}
		}()
	}
	wg.Wait()
	if n.Load() != 5 {
		t.Fatalf("%d attempts allowed, want 5", n.Load())
	}
}

func TestClientIP(t *testing.T) {
	r := httptest.NewRequest("POST", "/", nil)
	r.RemoteAddr = "10.0.0.3:5555"
	r.Header.Set("X-Forwarded-For", "6.6.6.6, 9.9.9.9, 10.0.0.2") // first entry is client-supplied spoof
	if got := clientIP(r, 0); got != "10.0.0.3" {
		t.Fatalf("hops=0: %s", got)
	}
	if got := clientIP(r, 2); got != "9.9.9.9" {
		t.Fatalf("hops=2: %s", got)
	}
}

func TestIPKey(t *testing.T) {
	s := &server{}
	for addr, want := range map[string]string{
		"1.2.3.4:1":                "1.2.3.4",
		"[::ffff:1.2.3.4]:1":       "1.2.3.4",
		"[2001:db8:1:2:3:4:5:6]:1": "2001:db8:1:2::/64",
		"[2001:db8:1:2::9]:1":      "2001:db8:1:2::/64",
	} {
		r := httptest.NewRequest("POST", "/", nil)
		r.RemoteAddr = addr
		if got := s.ipKey(r); got != want {
			t.Errorf("%s: got %s, want %s", addr, got, want)
		}
	}
}

// ---------- endpoints, against a stub database holding one user whose password is "right-password" ----------

type stubDB struct{ hash string }

func (d stubDB) Open(string) (driver.Conn, error)      { return d, nil }
func (d stubDB) Prepare(q string) (driver.Stmt, error) { return stubStmt{d, q}, nil }
func (d stubDB) Close() error                          { return nil }
func (d stubDB) Begin() (driver.Tx, error)             { return d, nil }
func (d stubDB) Commit() error                         { return nil }
func (d stubDB) Rollback() error                       { return nil }

type stubStmt struct {
	d stubDB
	q string
}

func (s stubStmt) Close() error                               { return nil }
func (s stubStmt) NumInput() int                              { return -1 }
func (s stubStmt) Exec([]driver.Value) (driver.Result, error) { return driver.RowsAffected(1), nil }
func (s stubStmt) Query([]driver.Value) (driver.Rows, error) {
	switch {
	case strings.Contains(s.q, "password_hash FROM users"):
		return &stubRows{row: []driver.Value{"u1", "a@example.com", "A", "h1", s.d.hash}}, nil
	case strings.Contains(s.q, "COUNT(*)"):
		return &stubRows{row: []driver.Value{int64(0)}}, nil
	case strings.Contains(s.q, "RETURNING id"):
		return &stubRows{row: []driver.Value{"new-id"}}, nil
	}
	return nil, fmt.Errorf("unexpected query: %s", s.q)
}

type stubRows struct {
	row  []driver.Value
	done bool
}

func (r *stubRows) Columns() []string { return make([]string, len(r.row)) }
func (r *stubRows) Close() error      { return nil }
func (r *stubRows) Next(dest []driver.Value) error {
	if r.done {
		return io.EOF
	}
	r.done = true
	copy(dest, r.row)
	return nil
}

var registerStub sync.Once

// authServer returns a function that posts JSON to an auth endpoint from the given IP.
func authServer(t *testing.T) func(path, ip, body string) *httptest.ResponseRecorder {
	t.Helper()
	registerStub.Do(func() {
		hash, err := bcrypt.GenerateFromPassword([]byte("right-password"), bcrypt.MinCost)
		if err != nil {
			t.Fatal(err)
		}
		sql.Register("authstub", stubDB{string(hash)})
	})
	db, err := sql.Open("authstub", "")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { db.Close() })
	s := &server{db: &DB{db}, cookiePath: "/", regMode: "open", guards: newGuards()}
	mux := http.NewServeMux()
	s.routes(mux)
	return func(path, ip, body string) *httptest.ResponseRecorder {
		r := httptest.NewRequest("POST", "/api/auth/"+path, strings.NewReader(body))
		r.RemoteAddr = ip + ":1234"
		w := httptest.NewRecorder()
		mux.ServeHTTP(w, r)
		return w
	}
}

func wantStatus(t *testing.T, w *httptest.ResponseRecorder, want int) {
	t.Helper()
	if w.Code != want {
		t.Fatalf("got %d (%s), want %d", w.Code, strings.TrimSpace(w.Body.String()), want)
	}
}

const (
	goodLogin = `{"email":"a@example.com","password":"right-password"}`
	badLogin  = `{"email":"a@example.com","password":"wrong"}`
)

func TestLoginLimitPerIP(t *testing.T) {
	post := authServer(t)
	for i := 0; i < 20; i++ { // successes are never limited
		wantStatus(t, post("login", "1.1.1.1", goodLogin), 200)
	}
	for i := 0; i < 10; i++ {
		wantStatus(t, post("login", "1.1.1.1", badLogin), 401)
	}
	w := post("login", "1.1.1.1", goodLogin) // blocked even with the right password
	wantStatus(t, w, 429)
	if w.Header().Get("Retry-After") == "" || !strings.Contains(w.Body.String(), "try again in 15 minutes") {
		t.Fatalf("unhelpful 429: %v %s", w.Header(), w.Body)
	}
	wantStatus(t, post("login", "2.2.2.2", goodLogin), 200)
}

func TestLoginLimitPerAccount(t *testing.T) {
	post := authServer(t)
	for i := 0; i < 50; i++ {
		wantStatus(t, post("login", fmt.Sprintf("1.1.1.%d", i), badLogin), 401)
	}
	wantStatus(t, post("login", "2.2.2.2", strings.Replace(badLogin, "a@example", " A@Example", 1)), 429)
	wantStatus(t, post("login", "2.2.2.2", strings.Replace(badLogin, "a@", "b@", 1)), 401)
}

func TestRegisterLimitPerIP(t *testing.T) {
	post := authServer(t)
	for i := 0; i < 20; i++ { // form mistakes don't count
		wantStatus(t, post("register", "1.1.1.1", `{"email":"n@example.com","password":"short"}`), 400)
	}
	body := `{"email":"n@example.com","password":"long-enough"}`
	for i := 0; i < 10; i++ {
		wantStatus(t, post("register", "1.1.1.1", body), 201)
	}
	wantStatus(t, post("register", "1.1.1.1", body), 429)
	wantStatus(t, post("register", "2.2.2.2", body), 201)
}
