package main

import (
	"encoding/json"
	"net/http"
	"strings"
)

// The household's "virtual grocery store": a grid floorplan of aisles and sections plus
// entrance and checkout markers. The shopping list walks it in order (the route itself is
// computed in the web client). Ingredients point at a section by id; extras on a grocery
// list can point at one directly.

const (
	storeMinSize     = 8
	storeMaxW        = 80
	storeMaxH        = 60
	storeMaxSections = 120
	storeMaxDoors    = 12
	storeMaxName     = 60
)

type StoreSection struct {
	ID         string   `json:"id"`
	Name       string   `json:"name"`
	Kind       string   `json:"kind"` // aisle (shelving you walk end to end) | area (open floor, counters, wall runs)
	X          int      `json:"x"`
	Y          int      `json:"y"`
	W          int      `json:"w"`
	H          int      `json:"h"`
	Categories []string `json:"categories"` // list categories that land here when an item has no section of its own
}

type StoreDoor struct {
	ID   string `json:"id"`
	Name string `json:"name"`
	Kind string `json:"kind"` // entrance | checkout
	X    int    `json:"x"`
	Y    int    `json:"y"`
}

type StoreLayout struct {
	Width    int            `json:"width"`
	Height   int            `json:"height"`
	Sections []StoreSection `json:"sections"`
	Doors    []StoreDoor    `json:"doors"`
	// Routes holds a hand-set walking order (section ids) per entrance id. An entrance
	// without one gets the computed route; sections missing from an order go after it.
	Routes    map[string][]string `json:"routes"`
	UpdatedAt *string             `json:"updatedAt"`
}

func emptyStore() *StoreLayout {
	return &StoreLayout{Width: 40, Height: 28, Sections: []StoreSection{}, Doors: []StoreDoor{}, Routes: map[string][]string{}}
}

func clampInt(v, lo, hi int) int {
	if v < lo {
		return lo
	}
	if v > hi {
		return hi
	}
	return v
}

func cleanID(id string) (string, bool) {
	id = strings.TrimSpace(id)
	if id == "" || len(id) > 40 {
		return "", false
	}
	for _, r := range id {
		if !(r == '-' || r == '_' || (r >= '0' && r <= '9') || (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z')) {
			return "", false
		}
	}
	return id, true
}

func cleanName(s, def string) string {
	s = strings.TrimSpace(s)
	if s == "" {
		s = def
	}
	if r := []rune(s); len(r) > storeMaxName {
		s = string(r[:storeMaxName])
	}
	return s
}

// cleanStore validates a layout and normalizes it: shapes are clamped inside the floor,
// names trimmed, categories de-duplicated.
func cleanStore(l *StoreLayout) error {
	if l.Width < storeMinSize || l.Width > storeMaxW || l.Height < storeMinSize || l.Height > storeMaxH {
		return errBad("store size must be between 8×8 and 80×60")
	}
	if len(l.Sections) > storeMaxSections {
		return errBad("too many sections")
	}
	if len(l.Doors) > storeMaxDoors {
		return errBad("too many entrances and checkouts")
	}
	seen := map[string]bool{}
	if l.Sections == nil {
		l.Sections = []StoreSection{}
	}
	for i := range l.Sections {
		sec := &l.Sections[i]
		id, ok := cleanID(sec.ID)
		if !ok || seen[id] {
			return errBad("each section needs a unique id")
		}
		seen[id] = true
		sec.ID = id
		if sec.Kind != "aisle" && sec.Kind != "area" {
			sec.Kind = "area"
		}
		sec.Name = cleanName(sec.Name, "Section")
		sec.W = clampInt(sec.W, 1, l.Width)
		sec.H = clampInt(sec.H, 1, l.Height)
		sec.X = clampInt(sec.X, 0, l.Width-sec.W)
		sec.Y = clampInt(sec.Y, 0, l.Height-sec.H)
		cats := []string{}
		have := map[string]bool{}
		for _, c := range sec.Categories {
			c = strings.TrimSpace(c)
			if c != "" && !have[c] && len(cats) < 20 {
				have[c] = true
				cats = append(cats, cleanName(c, c))
			}
		}
		sec.Categories = cats
	}
	if l.Doors == nil {
		l.Doors = []StoreDoor{}
	}
	for i := range l.Doors {
		d := &l.Doors[i]
		id, ok := cleanID(d.ID)
		if !ok || seen[id] {
			return errBad("each entrance and checkout needs a unique id")
		}
		seen[id] = true
		d.ID = id
		if d.Kind != "entrance" && d.Kind != "checkout" {
			d.Kind = "entrance"
		}
		def := "Entrance"
		if d.Kind == "checkout" {
			def = "Checkout"
		}
		d.Name = cleanName(d.Name, def)
		d.X = clampInt(d.X, 0, l.Width-1)
		d.Y = clampInt(d.Y, 0, l.Height-1)
	}
	// keep only orders for entrances that exist, naming sections that exist, once each
	secs := map[string]bool{}
	for _, sec := range l.Sections {
		secs[sec.ID] = true
	}
	entrances := map[string]bool{}
	for _, d := range l.Doors {
		if d.Kind == "entrance" {
			entrances[d.ID] = true
		}
	}
	routes := map[string][]string{}
	for door, ids := range l.Routes {
		if !entrances[door] {
			continue
		}
		seenSec := map[string]bool{}
		order := []string{}
		for _, id := range ids {
			if secs[id] && !seenSec[id] {
				seenSec[id] = true
				order = append(order, id)
			}
		}
		if len(order) > 0 {
			routes[door] = order
		}
	}
	l.Routes = routes
	l.UpdatedAt = nil
	return nil
}

func (s *server) loadStore(hid string) (*StoreLayout, error) {
	var raw []byte
	var at string
	err := s.db.QueryRow(`SELECT layout, to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') FROM store_layouts WHERE household_id=?`, hid).Scan(&raw, &at)
	if isNoRows(err) {
		return emptyStore(), nil
	}
	if err != nil {
		return nil, err
	}
	l := emptyStore()
	if err := json.Unmarshal(raw, l); err != nil {
		return nil, err
	}
	if l.Sections == nil {
		l.Sections = []StoreSection{}
	}
	if l.Doors == nil {
		l.Doors = []StoreDoor{}
	}
	if l.Routes == nil {
		l.Routes = map[string][]string{}
	}
	l.UpdatedAt = &at
	return l, nil
}

func (s *server) getStore(w http.ResponseWriter, r *http.Request, u *User) (any, error) {
	return s.loadStore(u.HouseholdID)
}

// putStore replaces the layout. Ingredients and list items that pointed at a section
// that no longer exists are unplaced, so they fall back to category matching.
func (s *server) putStore(w http.ResponseWriter, r *http.Request, u *User) (any, error) {
	var in StoreLayout
	if err := decode(r, &in); err != nil {
		return nil, err
	}
	if err := cleanStore(&in); err != nil {
		return nil, err
	}
	raw, err := json.Marshal(in)
	if err != nil {
		return nil, err
	}
	ids := make([]string, 0, len(in.Sections))
	for _, sec := range in.Sections {
		ids = append(ids, sec.ID)
	}
	keep, _ := json.Marshal(ids)

	tx, err := s.db.Begin()
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	if _, err := tx.Exec(`INSERT INTO store_layouts(household_id,layout,updated_by) VALUES(?,?,?)
		ON CONFLICT (household_id) DO UPDATE SET layout=EXCLUDED.layout, updated_at=now(), updated_by=EXCLUDED.updated_by`,
		u.HouseholdID, string(raw), u.ID); err != nil {
		return nil, err
	}
	if _, err := tx.Exec(`UPDATE ingredients SET section_id=NULL WHERE household_id=? AND section_id IS NOT NULL
		AND NOT (section_id = ANY (SELECT jsonb_array_elements_text(?::jsonb)))`, u.HouseholdID, string(keep)); err != nil {
		return nil, err
	}
	if _, err := tx.Exec(`UPDATE grocery_items g SET section_id=NULL FROM menus m WHERE m.id=g.menu_id AND m.household_id=?
		AND g.section_id IS NOT NULL AND NOT (g.section_id = ANY (SELECT jsonb_array_elements_text(?::jsonb)))`, u.HouseholdID, string(keep)); err != nil {
		return nil, err
	}
	if err := tx.Tx.Commit(); err != nil {
		return nil, err
	}
	return s.loadStore(u.HouseholdID)
}

// sectionArg reads an optional section id from a request body field: nil / "" clears it.
func sectionArg(v *string) (*string, error) {
	if v == nil || strings.TrimSpace(*v) == "" {
		return nil, nil
	}
	id, ok := cleanID(*v)
	if !ok {
		return nil, errBad("bad section id")
	}
	return &id, nil
}

// setIngredientSection places one ingredient in the store (or unplaces it with null).
func (s *server) setIngredientSection(w http.ResponseWriter, r *http.Request, u *User) (any, error) {
	id, err := pathID(r, "id")
	if err != nil {
		return nil, err
	}
	var in struct {
		SectionID *string `json:"sectionId"`
	}
	if err := decode(r, &in); err != nil {
		return nil, err
	}
	sec, err := sectionArg(in.SectionID)
	if err != nil {
		return nil, err
	}
	res, err := s.db.Exec(`UPDATE ingredients SET section_id=? WHERE id=? AND household_id=?`, sec, id, u.HouseholdID)
	if err != nil {
		return nil, err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return nil, errNotFound
	}
	// a list item's own placement would hide the new one
	_, _ = s.db.Exec(`UPDATE grocery_items SET section_id=NULL WHERE ingredient_id=?`, id)
	return map[string]any{"id": id, "sectionId": sec}, nil
}
