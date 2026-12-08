// Shared header for the instructor screens (ADMIN_EMAILS only; the server enforces it).
import { NavLink } from 'react-router-dom';

export const FORBIDDEN = 'Instructor access only.';

export default function InstructorNav({ title }) {
  const cls = ({ isActive }) => `if-tab${isActive ? ' if-tab--active' : ''}`;
  return (
    <header className="if-header">
      <h1 className="if-title">{title}</h1>
      <nav className="if-tabs" aria-label="Instructor">
        <NavLink to="/instructor/finals" className={cls}>Finals</NavLink>
        <NavLink to="/instructor/forms" className={cls}>Forms</NavLink>
      </nav>
    </header>
  );
}
