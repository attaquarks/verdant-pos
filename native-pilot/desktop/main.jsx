import React, { useState } from "react";
import { createRoot } from "react-dom/client";
import "./pilot.css";
import rice from "./demo-rice.svg";

function Pilot() {
  const [signed, sign] = useState(false);
  const [receipt, record] = useState(false);
  const [photo, view] = useState(false);
  const leave = () => {
    view(false);
    record(false);
    sign(false);
  };
  return (
    <main>
      <p className="tag">SYNTHETIC DATA · NO LIVE BACKEND</p>
      <h1>Verdant POS Cloud Pilot</h1>
      {signed ? (
        <section>
          <h2>Demo shop inventory</h2>
          <p>Demo rice • Stock: {receipt ? "8" : "10"}</p>
          <div className="controls">
            <button onClick={() => view(true)}>View sample photo</button>
            <button onClick={() => record(true)}>
              {receipt ? "Retry same demo sale" : "Record demo sale"}
            </button>
            <button onClick={leave}>Sign out</button>
          </div>
          {photo && (
            <img
              src={rice}
              alt="Illustrated sample rice bag"
              width={110}
              height={110}
            />
          )}
          {receipt && <p role="status">Demo receipt 001 • Stock: 8</p>}
        </section>
      ) : (
        <button onClick={() => sign(true)}>Enter demo shop</button>
      )}
    </main>
  );
}

createRoot(document.getElementById("root")).render(<Pilot />);
