interface FormReviewProps {
  origin: string;
  label: string;
  /** Each entry reads "name: value". */
  fields: string[];
  onCancel: () => void;
  onSend: () => void;
}

export function FormReview({ origin, label, fields, onCancel, onSend }: FormReviewProps) {
  return (
    <section className="review" role="alert">
      <strong>Send this form?</strong>
      <p>The agent is about to use “{label}” on {origin.replace(/^https?:\/\//, "")}.</p>
      {fields.length > 0 ? (
        <dl>
          {fields.map((field, index) => {
            const split = field.indexOf(": ");
            return (
              <div key={index}>
                <dt>{field.slice(0, split)}</dt>
                <dd>{field.slice(split + 2) || "(empty)"}</dd>
              </div>
            );
          })}
        </dl>
      ) : null}
      <div className="speed-options">
        <button type="button" onClick={onCancel}>Don't send, stop</button>
        <button type="button" className="primary-button" onClick={onSend}>Send</button>
      </div>
    </section>
  );
}
