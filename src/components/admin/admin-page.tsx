/** The frame of an admin screen: a title, a one-line purpose, the content. */
export function AdminPage({
  title,
  description,
  actions,
  children,
}: {
  title: string;
  description: string;
  actions?: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <div className="h-full overflow-y-auto">
      <div className="mx-auto flex w-full max-w-5xl flex-col gap-7 px-4 pt-4 pb-16 sm:px-8 sm:pt-6">
        <header className="flex flex-wrap items-end justify-between gap-4">
          <div className="flex min-w-0 flex-col gap-1.5">
            <h1 className="text-display font-semibold">{title}</h1>
            <p className="max-w-prose text-sm text-muted-foreground">{description}</p>
          </div>
          {actions}
        </header>
        {children}
      </div>
    </div>
  );
}
