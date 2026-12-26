import { SelectField } from "../ui/select";
import { AWS_REGION_OPTIONS } from "./connection-helpers";

/** The region an AWS connection signs its requests for. */
export function AwsRegionField({
  region,
  onRegionChange,
  readOnly,
}: {
  region: string;
  onRegionChange: (nextRegion: string) => void;
  readOnly: boolean;
}) {
  return (
    <div className="grid min-w-0 grid-cols-1 gap-1.5 text-sm font-medium">
      <input type="hidden" name="region" value={region} />
      <span>AWS Region</span>
      <SelectField
        value={region}
        onValueChange={onRegionChange}
        options={AWS_REGION_OPTIONS}
        disabled={readOnly}
        aria-label="AWS Region"
      />
    </div>
  );
}
