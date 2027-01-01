// Short, reviewed items stay local. The links document sources for editors.
const facts = [
  // https://science.nasa.gov/venus/venus-facts/
  'Venus takes longer to spin once than to orbit the Sun.',
  // https://science.nasa.gov/solar-system/planets/mars/what-does-a-sunrise-sunset-look-like-on-mars/
  'On Mars, fine dust gives the sky a blue glow at sunset.',
  // https://science.nasa.gov/saturn/facts/
  'Saturn is nine Earths wide, yet less dense than water.',
  // https://science.nasa.gov/uranus/facts/
  'Some moons of Uranus bear names from Shakespeare’s plays.',
  // https://science.nasa.gov/sun/facts/
  'The Sun is big enough to fit about 1.3 million Earths inside.',
  // https://oceanservice.noaa.gov/facts/largest-waterfall.html
  'Earth’s largest waterfall lies under the Denmark Strait.',
  // https://oceanservice.noaa.gov/facts/midoceanridge.html
  'About 90% of Earth’s longest mountain range lies underwater.',
  // https://oceanservice.noaa.gov/facts/sound.html
  'Sound is over four times faster in seawater than in air.',
  // https://oceanexplorer.noaa.gov/ocean-fact/pacific-size/
  'The Pacific covers more area than all continents combined.',
  // https://ocean.si.edu/ocean-life/invertebrates/octopuses-squids-and-relatives
  'An octopus has three hearts. Two pump blood through its gills.',
  // https://nationalzoo.si.edu/animals/american-flamingo
  'Food pigments give flamingos their pink feathers.',
  // https://noaa.gov/jetstream/lightning/sound-of-thunder
  'Lightning can heat nearby air to about 30,000°C.',
  // https://www.toureiffel.paris/en/news/130-years/how-long-can-tower-last
  'Sunlight makes the Eiffel Tower’s tip trace a tiny circle.',
  // https://extensionentomology.tamu.edu/wp-content/uploads/sites/5/2016/10/Honey-Bee-Biology-Part-2.pdf
  'Honeybees use a dance to point the way to food.'
];

const business = [
  // https://www.infosys.com/about/overview.html
  'Seven engineers started Infosys in 1981 with just $250.',
  // https://www.tata.com/about-us/tata-group-our-heritage/Our-Timeline-The-Early-Years-1868-1917
  'At 29, Jamsetji Tata started a trading firm with ₹21,000.',
  // https://amul.com/files/pdf/Final_English_GCMMF_PressRelease_for_AnnualGeneralMeeting_on_20thJuly2021.pdf
  'Amul began with dairy farmers in two villages in 1946.',
  // https://www.nintendo.co.jp/corporate/en/history/index.html
  'What did Nintendo sell in 1889? Japanese playing cards.',
  // https://www.ikea.com/gb/en/newsroom/stories/ikea-80th-anniversary-pub8a3d67a0/
  'Ingvar Kamprad founded IKEA in Sweden at age 17.',
  // https://guide.michelin.com/gb/en/about-us
  'Michelin launched a travel guide to help sell tyres.',
  // https://www.aboutamazon.com/news/workplace/first-amazon-office-jeff-bezos-garage
  'Jeff Bezos opened Amazon as an online bookshop in 1995.',
  // https://about.starbucks.com/history/our-name/
  'Starbucks is named after the first mate in Moby Dick.',
  // https://www.lego.com/en-gb/aboutus/news/2026/february/90-year-history-of-the-lego-name
  'LEGO’s founder made wooden toys before plastic bricks.',
  // https://www.sony.com/en/SonyInfo/CorporateInfo/History/SonyHistory/1-01.html
  'Sony co-founder Masaru Ibuka once built a rice cooker.',
  // https://global.toyota/en/company/profile/museums/sakichi/
  'Toyota’s story began with looms for weaving cloth.',
  'After a 50% drop, sales have to double to recover.',
  'Two 20% discounts in a row bring a ₹1,000 price down to ₹640.',
  'Buy at ₹80, sell at ₹100. Markup is 25%, gross margin 20%.'
];

// Allow ten characters per second plus five seconds to finish reading.
export function readingTimeMs(text) {
  return (Math.ceil(text.length / 10) + 5) * 1000;
}

function shuffle(items) {
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

export function createTriviaDeck() {
  const [first, second] = shuffle([facts, business]).map(shuffle);
  const cards = first.flatMap((item, i) => [item, second[i]]);
  let next = 0;
  return {
    peek: () => cards[next],
    // A re-render or a repeated React effect must not skip a card.
    markShown(text) {
      if (cards[next] === text) next = (next + 1) % cards.length;
    }
  };
}
