export default function Landscape() {
    return (
        <svg className="landscape" viewBox="0 0 540 460" preserveAspectRatio="xMidYMid slice" aria-hidden="true">
            <defs>
                <linearGradient id="sky" x2="0" y2="1">
                    <stop stopColor="#9ccabb" />
                    <stop offset=".68" stopColor="#f4e8bb" />
                </linearGradient>
                <linearGradient id="water" x2="0" y2="1">
                    <stop stopColor="#9dcabc" />
                    <stop offset="1" stopColor="#458b82" />
                </linearGradient>
                <path id="pine" d="M0 0l-10 34h5l-11 20h8l-13 25h18v14h6V79h18L8 54h8L5 34h5Z" />
            </defs>
            <path fill="url(#sky)" d="M0 0h540v460H0z" />
            <circle cx="266" cy="177" r="85" fill="#ffda67" />
            <g fill="none" stroke="#fff5c9" opacity=".8">
                {[108, 131, 154].map((r) => (
                    <circle key={r} cx="266" cy="177" r={r} />
                ))}
            </g>
            <g fill="none" stroke="#225344" strokeLinecap="round" strokeWidth="3">
                <path d="M322 105q9 -1 14 6 3 -9 12 -11M353 79q6 -1 10 5 1 -6 8 -8M377 108q6 -1 10 4 2 -6 8 -7" />
            </g>
            <path fill="#79ac96" d="M0 158Q110 119 229 211T540 146V300H0Z" />
            <path fill="#4a907c" d="M90 295Q186 241 309 214T540 125v175H90Z" />
            <path fill="#286958" d="M0 178Q69 179 158 235L280 283H0ZM540 188Q415 217 333 274L316 285H540Z" />
            <path fill="url(#water)" d="M0 282H540V460H0Z" />
            <path
                stroke="#f8dfa0"
                strokeWidth="4"
                strokeLinecap="round"
                d="M211 288h108m-88 9h70m-51 9h76m-98 9h49m-22 12h42m-54 15h28m-5 15h11"
            />
            <g fill="#175343">
                <path d="M0 247Q116 259 200 312L0 327ZM540 249Q460 250 361 306L540 311Z" />
                <use href="#pine" x="85" y="195" />
                <use href="#pine" x="120" y="207" />
                <use href="#pine" x="457" y="187" />
                <use href="#pine" x="421" y="214" />
            </g>
            <g fill="#103e35">
                <path d="M0 278Q98 296 169 377T397 460H0ZM540 295Q410 307 345 398T191 460H540Z" />
                <use href="#pine" transform="translate(36 104) scale(2.5)" />
                <use href="#pine" transform="translate(102 238) scale(1.3)" />
                <use href="#pine" transform="translate(502 130) scale(2.4)" />
                <use href="#pine" transform="translate(445 257) scale(1.4)" />
            </g>
        </svg>
    );
}
