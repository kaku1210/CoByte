import type { ColorValue } from "react-native";
import Svg, { Path } from "react-native-svg";
import { withUniwind } from "uniwind";

const ThemedPath = withUniwind(Path);

export function CoByteWordmark(props: {
  readonly height: number;
  readonly color?: ColorValue;
  readonly colorClassName?: string;
}) {
  const aspectRatio = 84.3 / 51;
  return (
    <Svg
      accessibilityLabel="CoByte"
      height={props.height}
      width={props.height * aspectRatio}
      viewBox="21.5 38.5 84.3 51"
    >
      <ThemedPath
        d="M39.8 38.5H59.2C60.08 38.5 60.8 39.22 60.8 40.1V46.9C60.8 47.78 60.08 48.5 59.2 48.5H42.9C41.88 48.5 40.94 49.04 40.42 49.92L32.1 64L40.42 78.08C40.94 78.96 41.88 79.5 42.9 79.5H59.2C60.08 79.5 60.8 80.22 60.8 81.1V87.9C60.8 88.78 60.08 89.5 59.2 89.5H39.8C37.45 89.5 35.27 88.26 34.08 86.24L22.58 66.76C21.54 65.06 21.54 62.94 22.58 61.24L34.08 41.76C35.27 39.74 37.45 38.5 39.8 38.5Z"
        color={props.color}
        colorClassName={props.colorClassName}
        fill="currentColor"
      />
      <ThemedPath
        fillRule="evenodd"
        clipRule="evenodd"
        d="M66.6 38.5H88.2C97.8 38.5 104.1 44.1 104.1 52.1C104.1 57.4 101.1 61.3 96.4 63.1C102.2 64.9 105.8 69.4 105.8 75.5C105.8 84.1 99.1 89.5 88.9 89.5H66.6C65.72 89.5 65 88.78 65 87.9V74.1C65 73.22 65.72 72.5 66.6 72.5H73.4C74.28 72.5 75 73.22 75 74.1V79.7H88.1C93.2 79.7 95.8 77.7 95.8 74.2C95.8 70.6 93.1 68.7 87.7 68.7H66.6C65.72 68.7 65 67.98 65 67.1V60.9C65 60.02 65.72 59.3 66.6 59.3H87.1C91.9 59.3 94.3 57.4 94.3 53.9C94.3 50.4 91.9 48.3 87.1 48.3H75V53.9C75 54.78 74.28 55.5 73.4 55.5H66.6C65.72 55.5 65 54.78 65 53.9V40.1C65 39.22 65.72 38.5 66.6 38.5Z"
        color={props.color}
        colorClassName={props.colorClassName}
        fill="currentColor"
      />
    </Svg>
  );
}
