import type { ComponentProps } from "react";
import { Button } from "./components/ui/button";

export function ActionLink({
  children,
  className,
  ...anchor
}: ComponentProps<"a">) {
  return (
    <Button
      variant="outline"
      data-variant="outline"
      nativeButton={false}
      className={className}
      render={<a {...anchor} role="link" />}
      onKeyDown={(event) => {
        if (event.key === " ") event.preventBaseUIHandler();
      }}
      onKeyUp={(event) => {
        if (event.key === " ") event.preventBaseUIHandler();
      }}
    >
      {children}
    </Button>
  );
}
