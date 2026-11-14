import { Link } from "react-router-dom"
import { Icon } from "../components/Icon"
import { useAuth } from "../lib/auth"

export default function More() {
  const { user, logout } = useAuth()
  const items = [
    { to: "/recipes", icon: "book", t: "Recipes", d: "Your recipe box" },
    { to: "/history", icon: "history", t: "History", d: "Past menus, skipped & shelved meals" },
    { to: "/trends", icon: "chart", t: "Trends", d: "Spending, favorites & grocery mix" },
    { to: "/ingredients", icon: "leaf", t: "Ingredients", d: "Your pantry catalog & prices" },
    { to: "/store", icon: "map", t: "Store layout", d: "Map your store so the list follows your route" },
    { to: "/settings", icon: "gear", t: "Settings", d: "Shopping day & display preferences" },
    { to: "/household", icon: "users", t: "Household", d: "Members & invite code" },
  ]
  return (
    <div className="stack">
      <h1>More</h1>
      {items.map((i) => (
        <Link key={i.to} to={i.to} className="sheet row" style={{ textDecoration: "none", color: "inherit" }}>
          <span style={{ color: "var(--tomato)" }}><Icon name={i.icon} size={26} /></span>
          <div className="grow"><h3>{i.t}</h3><div className="muted small">{i.d}</div></div>
          <Icon name="right" />
        </Link>
      ))}
      <div className="sheet flat row spread">
        <div><b>{user?.name}</b><div className="muted small">{user?.email}</div></div>
        <button className="btn small" onClick={logout}>Sign out</button>
      </div>
    </div>
  )
}
