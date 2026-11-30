// The production icon, as GitHub shows the CoByte app, whatever this build's channel.
import appIconUrl from "../../../../assets/prod/cobyte-prod-web-apple-touch-180.png";

export function CoByteAppIcon(props: { readonly className?: string }) {
  return <img src={appIconUrl} alt="" className={props.className} />;
}
