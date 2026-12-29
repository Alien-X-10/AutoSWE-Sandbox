export default function ThemeToggle({ theme, onToggle, className = '' }) {
  const isLight = theme === 'light';
  const label = isLight
    ? 'Switch to Obsidian dark theme'
    : 'Switch to Daylight light theme';

  return (
    <button
      type="button"
      className={`theme-toggle-btn ${isLight ? 'is-light' : ''} ${className}`.trim()}
      onClick={onToggle}
      aria-label={label}
      aria-pressed={isLight}
      title={isLight ? 'Daylight theme ON — switch to dark mode' : 'Obsidian theme ON — switch to light mode'}
    >
      {isLight ? (
        <svg
          width="19"
          height="19"
          viewBox="0 0 24 24"
          fill="none"
          aria-hidden="true"
          className="theme-bulb-icon is-lit"
        >
          {/* Subtle light rays */}
          <line x1="12" y1="1.5" x2="12" y2="3.5" stroke="#f5b82e" strokeWidth="1.9" strokeLinecap="round" />
          <line x1="4.9" y1="4.4" x2="6.3" y2="5.8" stroke="#f5b82e" strokeWidth="1.9" strokeLinecap="round" />
          <line x1="19.1" y1="4.4" x2="17.7" y2="5.8" stroke="#f5b82e" strokeWidth="1.9" strokeLinecap="round" />
          <line x1="2.5" y1="11" x2="4.5" y2="11" stroke="#f5b82e" strokeWidth="1.9" strokeLinecap="round" />
          <line x1="19.5" y1="11" x2="21.5" y2="11" stroke="#f5b82e" strokeWidth="1.9" strokeLinecap="round" />
          {/* Glowing golden bulb */}
          <path
            d="M9 17.5V16a6 6 0 1 1 6 0v1.5a1 1 0 0 1-1 1h-4a1 1 0 0 1-1-1z"
            fill="url(#bulbGlowGrad)"
            stroke="#c9890b"
            strokeWidth="1.6"
            strokeLinejoin="round"
          />
          {/* Inner highlight arc */}
          <path
            d="M9.6 9.8a2.7 2.7 0 0 1 1.9-2.2"
            stroke="#fffbe6"
            strokeWidth="1.35"
            strokeLinecap="round"
          />
          {/* Base screw lines */}
          <line x1="9.5" y1="20.5" x2="14.5" y2="20.5" stroke="#9a6b0c" strokeWidth="1.7" strokeLinecap="round" />
          <line x1="10.5" y1="22.5" x2="13.5" y2="22.5" stroke="#9a6b0c" strokeWidth="1.7" strokeLinecap="round" />
          <defs>
            <radialGradient id="bulbGlowGrad" cx="50%" cy="42%" r="60%">
              <stop offset="0%" stopColor="#fff7cc" />
              <stop offset="55%" stopColor="#fbd15b" />
              <stop offset="100%" stopColor="#e29e18" />
            </radialGradient>
          </defs>
        </svg>
      ) : (
        <svg
          width="19"
          height="19"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.8"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
          className="theme-bulb-icon"
        >
          <path d="M9 17.5V16a6 6 0 1 1 6 0v1.5a1 1 0 0 1-1 1h-4a1 1 0 0 1-1-1z" />
          <line x1="9.5" y1="20.5" x2="14.5" y2="20.5" />
          <line x1="10.5" y1="22.5" x2="13.5" y2="22.5" />
        </svg>
      )}
    </button>
  );
}
