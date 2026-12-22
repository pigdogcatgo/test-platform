export function BrandMark({ demoMode = false }) {
  return (
    <div className="brand-lockup" aria-label={demoMode ? 'Practice Platform Prototype' : 'MATHCOUNTS Test Admin'}>
      <span className="brand-mark" aria-hidden="true">
        <span />
        <span />
        <span />
        <span />
      </span>
      <span className="brand-name">{demoMode ? 'Practice Platform' : 'MATHCOUNTS'}</span>
    </div>
  );
}

export function AuthLayout({ children }) {
  return (
    <main className="auth-page">
      <section className="auth-card" aria-labelledby="login-heading">
        <h1 id="login-heading">Daniel Dimitrov's Test Administration Platform</h1>
        {children}
      </section>
    </main>
  );
}

export function PasswordField({ id, label = 'Password', value, onChange, autoComplete, visible, onToggle, hint, required = true, minLength }) {
  return (
    <div className="auth-field">
      <label htmlFor={id}>{label}</label>
      <div className="password-wrapper">
        <input
          id={id}
          name={id}
          type={visible ? 'text' : 'password'}
          value={value}
          onChange={onChange}
          autoComplete={autoComplete}
          required={required}
          minLength={minLength}
          aria-describedby={hint ? `${id}-hint` : undefined}
        />
        <button
          type="button"
          className="toggle-password"
          onClick={onToggle}
          aria-label={visible ? 'Hide password' : 'Show password'}
          aria-pressed={visible}
        >
          {visible ? 'Hide' : 'Show'}
        </button>
      </div>
      {hint && <p id={`${id}-hint`} className="auth-field-hint">{hint}</p>}
    </div>
  );
}
