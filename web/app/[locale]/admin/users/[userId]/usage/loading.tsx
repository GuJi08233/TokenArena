export default function AdminUserUsageLoading() {
  return (
    <main className="min-h-screen bg-muted/30">
      <div className="mx-auto flex w-full max-w-7xl flex-col gap-4 px-4 py-6 sm:px-6 lg:px-8">
        <div className="h-18 animate-pulse rounded-xl bg-muted" />
        <div className="h-9 animate-pulse rounded-lg bg-muted" />
        <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
          {["cost", "tokens", "time", "sessions"].map((key) => (
            <div key={key} className="h-24 animate-pulse rounded-xl bg-muted" />
          ))}
        </div>
        <div className="h-[25rem] animate-pulse rounded-xl bg-muted" />
        <div className="grid gap-3 md:grid-cols-2">
          <div className="h-64 animate-pulse rounded-xl bg-muted" />
          <div className="h-64 animate-pulse rounded-xl bg-muted" />
        </div>
        <div className="h-14 animate-pulse rounded-2xl bg-muted" />
      </div>
    </main>
  );
}
