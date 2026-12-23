import { modelMakerIconLayout, type ModelMaker } from "@t3tools/client-runtime/model-maker-icon";
import { useId, type SVGProps } from "react";

import { cn } from "~/lib/utils";

export function ModelMakerIcon({
  maker,
  className,
  ...props
}: { readonly maker: ModelMaker } & SVGProps<SVGSVGElement>) {
  const clipId = useId();
  const { viewBox, makerClip, pi, maker: marks } = modelMakerIconLayout;
  return (
    <svg
      {...props}
      viewBox={viewBox}
      data-model-maker={maker}
      className={cn("fill-current text-foreground", className)}
    >
      <clipPath id={clipId}>
        <path d={makerClip} />
      </clipPath>
      <g clipPath={`url(#${clipId})`}>
        <path transform={marks[maker].transform} fillRule="evenodd" d={marks[maker].d} />
      </g>
      <g transform={pi.transform}>
        {pi.paths.map((path) => (
          <path key={path.d} d={path.d} fillRule={path.fillRule} />
        ))}
      </g>
    </svg>
  );
}
