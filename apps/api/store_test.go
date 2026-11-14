package main

import "testing"

func TestCleanStore(t *testing.T) {
	l := StoreLayout{Width: 20, Height: 10,
		Sections: []StoreSection{{ID: "a", Name: "  ", Kind: "bogus", X: 18, Y: -3, W: 5, H: 40, Categories: []string{"Produce", " Produce", ""}}},
		Doors:    []StoreDoor{{ID: "d", Kind: "checkout", X: 99, Y: 99}},
	}
	if err := cleanStore(&l); err != nil {
		t.Fatal(err)
	}
	s := l.Sections[0]
	if s.Kind != "area" || s.Name != "Section" || s.W != 5 || s.H != 10 || s.X != 15 || s.Y != 0 {
		t.Fatalf("section not normalized: %+v", s)
	}
	if len(s.Categories) != 1 {
		t.Fatalf("categories not de-duplicated: %v", s.Categories)
	}
	if d := l.Doors[0]; d.X != 19 || d.Y != 9 || d.Name != "Checkout" {
		t.Fatalf("door not normalized: %+v", d)
	}

	dup := StoreLayout{Width: 20, Height: 10, Sections: []StoreSection{{ID: "a"}}, Doors: []StoreDoor{{ID: "a"}}}
	if cleanStore(&dup) == nil {
		t.Fatal("duplicate ids accepted")
	}
	bad := StoreLayout{Width: 20, Height: 10, Sections: []StoreSection{{ID: "a'; drop"}}}
	if cleanStore(&bad) == nil {
		t.Fatal("bad id accepted")
	}
	withRoutes := StoreLayout{Width: 20, Height: 10,
		Sections: []StoreSection{{ID: "a"}, {ID: "b"}},
		Doors:    []StoreDoor{{ID: "in", Kind: "entrance"}, {ID: "pay", Kind: "checkout"}},
		Routes:   map[string][]string{"in": {"b", "gone", "a", "b"}, "pay": {"a"}, "nope": {"a"}},
	}
	if err := cleanStore(&withRoutes); err != nil {
		t.Fatal(err)
	}
	if got := withRoutes.Routes; len(got) != 1 || len(got["in"]) != 2 || got["in"][0] != "b" || got["in"][1] != "a" {
		t.Fatalf("routes not cleaned: %v", got)
	}
	if cleanStore(&StoreLayout{Width: 2, Height: 10}) == nil {
		t.Fatal("tiny store accepted")
	}
}
