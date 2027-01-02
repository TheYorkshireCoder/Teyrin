import { Fragment, memo, useEffect, useId, useMemo, useState } from "react";
import type { ReactNode } from "react";

import {
  cardPhotoPagesV1,
  formatAnswerCardAmountV1,
  parseAnswerCardsV1,
  scaleAnswerCardAmountV1,
  type AnswerCardCalculatorV1,
  type AnswerCardImageV1,
  type AnswerCardItemV1,
} from "../../main/answer-cards";
import "./answer-cards.css";

// Shared by every card, so scrolling back to one does not load it again.
const loadedPhotos = new Map<string, Promise<string | null>>();

function loadPhoto(url: string): Promise<string | null> {
  const known = loadedPhotos.get(url);
  if (known) return known;
  const request = (
    window.teyrin?.cardPhoto?.(url) ?? Promise.resolve(null)
  ).catch(() => null);
  if (loadedPhotos.size >= 40) {
    const oldest = loadedPhotos.keys().next().value;
    if (oldest) loadedPhotos.delete(oldest);
  }
  loadedPhotos.set(url, request);
  void request.then((photo) => {
    if (!photo) loadedPhotos.delete(url);
  });
  return request;
}

/** A banner or a tiny picture is the site's artwork, not the product. */
function looksLikeAPhoto(image: HTMLImageElement): boolean {
  const { naturalHeight: height, naturalWidth: width } = image;
  return Math.min(width, height) >= 120 && width / height < 2.6;
}

function CardPhoto({ url }: { readonly url: string }) {
  const [photo, setPhoto] = useState<string | null>(null);
  const [ready, setReady] = useState(false);
  useEffect(() => {
    let current = true;
    setPhoto(null);
    setReady(false);
    void loadPhoto(url).then((found) => {
      if (current) setPhoto(found);
    });
    return () => {
      current = false;
    };
  }, [url]);
  if (!photo) return null;
  return (
    <div className="answer-card__photo" hidden={!ready}>
      <img
        // The title beside it already names what this shows.
        alt=""
        decoding="async"
        onError={() => setPhoto(null)}
        onLoad={(event) => {
          if (looksLikeAPhoto(event.currentTarget)) setReady(true);
          else setPhoto(null);
        }}
        src={photo}
      />
    </div>
  );
}

function ResolvedCardPhoto({ image }: { readonly image: AnswerCardImageV1 }) {
  const [failed, setFailed] = useState(false);
  if (failed) return null;
  return (
    <figure className="answer-card__photo answer-card__photo--story">
      <img
        alt={image.alt}
        loading="lazy"
        onError={() => setFailed(true)}
        referrerPolicy="no-referrer"
        src={image.url}
      />
      {image.attribution && <figcaption>{image.attribution}</figcaption>}
    </figure>
  );
}

function shopName(url: string): string {
  return new URL(url).hostname.replace(/^(?:www|m|shop)\./u, "");
}

function CardBody({
  calculator,
  item,
  onOpenLink,
  photoUrl,
  servings,
  showLink,
  showPhoto,
}: {
  readonly calculator?: AnswerCardCalculatorV1;
  readonly item: AnswerCardItemV1;
  readonly onOpenLink?: (url: string) => void;
  readonly photoUrl?: string;
  readonly servings?: number;
  readonly showLink: boolean;
  readonly showPhoto: boolean;
}) {
  const {
    amount: baseAmount,
    badge,
    chips,
    details,
    points,
    price,
    priceNote,
    subtitle,
    title,
    unit,
    url,
  } = item;
  const amount =
    baseAmount !== undefined && calculator && servings !== undefined
      ? scaleAnswerCardAmountV1(baseAmount, calculator, servings)
      : baseAmount;
  const [showDetails, setShowDetails] = useState(false);
  const detailsId = useId();
  const image = showPhoto ? item.image : undefined;
  return (
    <>
      <div className="answer-card__main">
        {photoUrl && <CardPhoto url={photoUrl} />}
        {image && <ResolvedCardPhoto image={image} />}
        <div className="answer-card__facts">
          {badge && (
            <span
              className={`answer-card__badge answer-card__badge--${item.tone ?? "green"}`}
            >
              {badge}
            </span>
          )}
          <h4 className="answer-card__title">{title}</h4>
          {subtitle && <p className="answer-card__subtitle">{subtitle}</p>}
          {amount !== undefined && (
            <p className="answer-card__amount">
              {formatAnswerCardAmountV1(amount)}
              {unit ? ` ${unit}` : ""}
            </p>
          )}
          {price && <p className="answer-card__price">{price}</p>}
          {priceNote && <p className="answer-card__price-note">{priceNote}</p>}
          {chips && (
            <ul className="answer-card__chips">
              {chips.map((chip) => (
                <li key={chip}>{chip}</li>
              ))}
            </ul>
          )}
        </div>
      </div>
      {points && (
        <ul className="answer-card__points">
          {points.map((point) => (
            <li key={point}>{point}</li>
          ))}
        </ul>
      )}
      {details && details.length > 0 && (
        <div className="answer-card__details">
          <button
            aria-controls={detailsId}
            aria-expanded={showDetails}
            aria-label={`${showDetails ? "Hide details" : "Details"} for ${item.title}`}
            className="secondary-button answer-card__details-toggle"
            onClick={() => setShowDetails((current) => !current)}
            type="button"
          >
            {showDetails ? "Hide details" : "Details"}
          </button>
          {showDetails && (
            <ul className="answer-card__points" id={detailsId}>
              {details.map((detail, index) => (
                <li key={`${index}-${detail}`}>{detail}</li>
              ))}
            </ul>
          )}
        </div>
      )}
      {showLink && url && onOpenLink && (
        <button
          className="secondary-button answer-card__open"
          onClick={() => onOpenLink(url)}
          title={url}
          type="button"
        >
          View at {shopName(url)}
        </button>
      )}
    </>
  );
}

/** The things an answer recommends, or the parts of a set-up, as cards. */
export const AnswerCards = memo(function AnswerCards({
  closed,
  code,
  fallback,
  onOpenLink,
  streaming = false,
}: {
  readonly closed: boolean;
  readonly code: string;
  readonly fallback: ReactNode;
  readonly onOpenLink?: (url: string) => void;
  readonly streaming?: boolean;
}) {
  const cards = useMemo(
    () => (closed ? parseAnswerCardsV1(code) : undefined),
    [closed, code],
  );
  const calculator = cards?.calculator;
  const [servings, setServings] = useState(calculator?.value ?? 0);
  useEffect(() => {
    setServings(calculator?.value ?? 0);
  }, [calculator]);
  if (!closed) {
    return (
      <div className="rich-card-loading" role="status">
        Putting the cards together…
      </div>
    );
  }
  if (!cards) return <>{fallback}</>;
  // Links and photos appear once Teyrin has finished and checked where they go.
  // Synced phone collection cards carry `photosResolved: true` (photos only, never links).
  const checked = !streaming && cards.schemaVersion === 1;
  const showPhoto = checked || (!streaming && cards.photosResolved === true);
  const photoPages = new Set(checked ? cardPhotoPagesV1(cards) : []);
  const body = (item: AnswerCardItemV1) => (
    <CardBody
      {...(calculator ? { calculator, servings } : {})}
      item={item}
      showLink={checked}
      showPhoto={showPhoto}
      {...(onOpenLink ? { onOpenLink } : {})}
      {...(item.url && photoPages.has(item.url) ? { photoUrl: item.url } : {})}
    />
  );
  return (
    <section
      aria-label={cards.title ?? (cards.link ? "Set-up" : "Picks")}
      className="answer-cards"
    >
      {cards.title && <h3 className="answer-cards__title">{cards.title}</h3>}
      {calculator && (
        <div className="answer-card__calculator">
          <span>{calculator.label}</span>
          <div className="answer-card__calculator-controls">
            <button
              aria-label={`Decrease ${calculator.label}`}
              disabled={servings <= calculator.min}
              onClick={() =>
                setServings((current) =>
                  Math.max(calculator.min, current - calculator.step),
                )
              }
              type="button"
            >
              −
            </button>
            <input
              aria-label={calculator.label}
              max={calculator.max}
              min={calculator.min}
              onChange={(event) => {
                const next = Number(event.currentTarget.value);
                if (Number.isFinite(next)) {
                  setServings(
                    Math.min(
                      calculator.max,
                      Math.max(calculator.min, Math.round(next)),
                    ),
                  );
                }
              }}
              step={calculator.step}
              type="number"
              value={servings}
            />
            <button
              aria-label={`Increase ${calculator.label}`}
              disabled={servings >= calculator.max}
              onClick={() =>
                setServings((current) =>
                  Math.min(calculator.max, current + calculator.step),
                )
              }
              type="button"
            >
              +
            </button>
          </div>
        </div>
      )}
      {cards.link ? (
        <div className="answer-card answer-card--setup">
          {cards.items.map((item, index) => (
            <Fragment key={`${index}-${item.title}`}>
              {index > 0 && (
                <div className="answer-card__link">
                  <span aria-hidden="true" className="answer-card__link-mark">
                    ⇅
                  </span>
                  <strong>{cards.link}</strong>
                  {cards.linkNote && <span>{cards.linkNote}</span>}
                </div>
              )}
              <div className="answer-card__part">{body(item)}</div>
            </Fragment>
          ))}
        </div>
      ) : (
        cards.items.map((item, index) => (
          <article className="answer-card" key={`${index}-${item.title}`}>
            {body(item)}
          </article>
        ))
      )}
    </section>
  );
});
