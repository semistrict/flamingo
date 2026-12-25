export function Problem({ title = "Something went wrong", error }) {
  return (
    <div role="alert">
      <h1>{title}</h1>
      <p className="muted">{error.message}</p>
    </div>
  );
}
