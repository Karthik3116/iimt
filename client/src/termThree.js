export function scheduledDay(days, date, choice) {
  const day = days.find(d => d.isoDate === date);
  if (!day || !choice) return day;
  const classes = day.classes.flatMap(slot => {
    if (!slot.options) return [slot];
    const match = slot.options.find(c => c.subject === choice.code && c.group === choice.group);
    return match ? [{ ...match, options: slot.options }] : [];
  });
  return classes.length ? { ...day, classes } : undefined;
}

export function courseSummary(summary, electives, choice) {
  if (!summary?.core) return { headers: [], rows: [] };
  const selected = electives.find(c => c.code === choice?.code);
  const rows = summary.core.map(course => [
    course.name, course.credits, ...(summary.stats[course.code] ?? Array(5).fill('—'))
  ]);
  rows.push([
    selected ? selected.name + ' · Group ' + choice.group : 'Core Elective',
    3, ...(selected && summary.electiveStats[choice.code + choice.group] || Array(5).fill('—'))
  ]);
  return {
    headers: ['Subject', 'Credits', 'Actual Teaching', 'Pre-Mid', 'Post-Mid', 'Guest Speaker', 'Total'],
    rows,
    credits: rows.reduce((total, row) => total + row[1], 0)
  };
}
