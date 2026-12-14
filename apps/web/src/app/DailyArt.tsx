import {
	BedIcon,
	CalendarBlankIcon,
	CoinIcon,
	DeviceMobileIcon,
	EyeIcon,
	FileTextIcon,
	FirstAidKitIcon,
	HouseIcon,
	ScrollIcon,
	ShieldCheckIcon,
	StorefrontIcon,
	WheelchairIcon,
	type Icon as IllustrationIcon
} from "@phosphor-icons/react";
import type { Models } from "./api";
import health from "./illustrations/health-card.svg";
import incident from "./illustrations/incident.svg";
import rescue from "./illustrations/rescue.svg";
import workMessage from "./illustrations/work-message.svg";

const designs: Record<string, string> = { "health-card": health, "locked-shutter": incident, "phone-message": workMessage, shield: rescue };
const icons: Record<string, IllustrationIcon> = {
	calendar: CalendarBlankIcon,
	coins: CoinIcon,
	"cracked-phone": DeviceMobileIcon,
	"first-aid-kit": FirstAidKitIcon,
	hospital: FirstAidKitIcon,
	"hospital-bed": BedIcon,
	house: HouseIcon,
	"leaking-ceiling": HouseIcon,
	"open-eye": EyeIcon,
	parcel: StorefrontIcon,
	protection: ShieldCheckIcon,
	scroll: ScrollIcon,
	"town-hall": StorefrontIcon,
	wheelchair: WheelchairIcon
};

export function DailyArt({ picture, kind }: { picture: Models["QuizIllustration"]; kind: "incident" | "rescue" | "quiz" | "timeline" }) {
	const source = designs[picture.key];
	const Icon = icons[picture.key] ?? FileTextIcon;
	const mark = kind === "incident" ? "!" : kind === "rescue" ? "✓" : undefined;
	return (
		<figure className="daily-art">
			<div className="daily-art-panel" data-kind={kind} role="img" aria-label={picture.label}>
				{source ? (
					<img src={source} alt="" />
				) : (
					<span className="daily-art-symbol">
						<Icon size={65} weight="duotone" aria-hidden="true" />
					</span>
				)}
				{mark && (
					<span className="daily-art-mark" aria-hidden="true">
						{mark}
					</span>
				)}
			</div>
			<figcaption className="metadata">{picture.label}</figcaption>
		</figure>
	);
}
